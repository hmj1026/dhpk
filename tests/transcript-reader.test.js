'use strict';

// Tests for scripts/lib/transcript-reader.js and
// skills/lesson-learn/scripts/extract.js over small synthetic transcripts.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { test, run, assert } = require('./_lib/tinytest');

const root = path.resolve(__dirname, '..');
const reader = require(path.join(root, 'scripts', 'lib', 'transcript-reader.js'));
const extractPath = path.join(root, 'skills', 'lesson-learn', 'scripts', 'extract.js');
const extract = require(extractPath);

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

const TS = '2026-11-30T10:00:00.000Z';
const user = (content, extra) => ({ type: 'user', timestamp: TS, message: { role: 'user', content }, ...extra });
const assistant = (content) => ({ type: 'assistant', timestamp: TS, message: { role: 'assistant', content } });

const claudeCases = [
  ['string content is a user_prompt', [user('hello there')], [{ kind: 'user_prompt', ts: TS, text: 'hello there' }]],
  [
    'array text content is a user_prompt',
    [user([{ type: 'text', text: 'part one' }, { type: 'text', text: 'part two' }])],
    [{ kind: 'user_prompt', ts: TS, text: 'part one\npart two' }],
  ],
  ['isMeta records are skipped', [user('meta text', { isMeta: true })], []],
  ['system-reminder strings are skipped', [user('<system-reminder>x</system-reminder>')], []],
  ['task-notification strings are skipped', [user('<task-notification>x</task-notification>')], []],
  ['tool_result-only records are not prompts', [user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])], []],
  [
    'command record yields a command event',
    [user('<command-name>/foo</command-name><command-message>foo</command-message>')],
    [{ kind: 'command', ts: TS, name: '/foo' }],
  ],
  [
    'tool_result is_error yields a tool_error capped at 4000 characters',
    [user([{ type: 'tool_result', tool_use_id: 't9', is_error: true, content: 'x'.repeat(5000) }])],
    [{ kind: 'tool_error', ts: TS, tool_use_id: 't9', text: 'x'.repeat(4000) }],
  ],
  [
    'Agent tool_use yields an agent_call',
    [assistant([{ type: 'tool_use', id: 'a1', name: 'Agent', input: { subagent_type: 'fast-worker', model: 'haiku', description: 'do it' } }])],
    [{ kind: 'agent_call', ts: TS, subagent_type: 'fast-worker', model: 'haiku', effort: null, description: 'do it' }],
  ],
  [
    'Skill tool_use yields a skill_call',
    [assistant([{ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'tdd-workflow' } }])],
    [{ kind: 'skill_call', ts: TS, skill: 'tdd-workflow' }],
  ],
];

for (const [name, records, expected] of claudeCases) {
  test(`readClaudeSession: ${name}`, () => {
    const file = writeJsonl(path.join(makeTempDir('dhpk-tr-'), 's.jsonl'), records);
    const result = reader.readClaudeSession(file);
    assert.strictEqual(result.error, null);
    assert.deepStrictEqual(result.events, expected);
  });
}

test('readClaudeSession: a corrupt line is counted and later lines still read', () => {
  const file = writeJsonl(path.join(makeTempDir('dhpk-tr-'), 's.jsonl'), ['{not json', user('after')]);
  const result = reader.readClaudeSession(file);
  assert.strictEqual(result.skipped.corruptJson, 1);
  assert.strictEqual(result.events.length, 1);
});

test('readClaudeSession: a missing file reports the fs error code', () => {
  const result = reader.readClaudeSession(path.join(makeTempDir('dhpk-tr-'), 'nope.jsonl'));
  assert.strictEqual(result.error, 'ENOENT');
  assert.deepStrictEqual(result.events, []);
});

const codexMsg = (role, texts) => ({
  type: 'response_item',
  timestamp: TS,
  payload: { type: 'message', role, content: texts.map((text) => ({ type: 'input_text', text })) },
});
const codexOut = (type, output) => ({ type: 'response_item', timestamp: TS, payload: { type, call_id: 'c1', output } });

const codexCases = [
  [
    'user message keeps real prompt and drops injected context',
    [codexMsg('user', ['<environment_context>cwd</environment_context>', '# AGENTS.md instructions', 'please fix it'])],
    [{ kind: 'user_prompt', ts: TS, text: 'please fix it' }],
  ],
  ['developer messages are ignored', [codexMsg('developer', ['rules'])], []],
  [
    'function_call_output with a nonzero exit is a heuristic tool_error',
    [codexOut('function_call_output', 'Exit code: 2\nboom')],
    [{ kind: 'tool_error', ts: TS, tool_use_id: 'c1', text: 'Exit code: 2\nboom', heuristic: true }],
  ],
  [
    'custom_tool_call_output object output with failed text is a tool_error',
    [codexOut('custom_tool_call_output', { output: 'step failed' })],
    [{ kind: 'tool_error', ts: TS, tool_use_id: 'c1', text: 'step failed', heuristic: true }],
  ],
  ['a clean output is not an error', [codexOut('function_call_output', 'Exit code: 0\nall good')], []],
  [
    'session_meta with a subagent source is an agent_call',
    [{ type: 'session_meta', timestamp: TS, payload: { source: { subagent: { thread_spawn: { agent_role: 'verifier' } } } } }],
    [{ kind: 'agent_call', ts: TS, subagent_type: 'verifier' }],
  ],
  [
    'session_meta subagent without a role is unknown',
    [{ type: 'session_meta', timestamp: TS, payload: { source: { subagent: {} } } }],
    [{ kind: 'agent_call', ts: TS, subagent_type: 'unknown' }],
  ],
  ['a cli session_meta yields no event', [{ type: 'session_meta', timestamp: TS, payload: { source: 'cli' } }], []],
];

for (const [name, records, expected] of codexCases) {
  test(`readCodexRollout: ${name}`, () => {
    const file = writeJsonl(path.join(makeTempDir('dhpk-tr-'), 'rollout-a.jsonl'), records);
    const result = reader.readCodexRollout(file);
    assert.strictEqual(result.error, null);
    assert.deepStrictEqual(result.events, expected);
  });
}

test('readCodexRollout: unknown record types are counted, never thrown', () => {
  const file = writeJsonl(path.join(makeTempDir('dhpk-tr-'), 'rollout-a.jsonl'), [
    { type: 'brand_new_thing', payload: {} },
    { type: 'event_msg', payload: {} },
    '{bad',
  ]);
  const result = reader.readCodexRollout(file);
  assert.strictEqual(result.skipped.unknown, 1);
  assert.strictEqual(result.skipped.corruptJson, 1);
});

function fixtureTree() {
  const base = makeTempDir('dhpk-tr-tree-');
  const claudeRoot = path.join(base, 'claude');
  const codexRoot = path.join(base, 'codex');
  const set = (file, iso) => {
    const t = new Date(iso);
    fs.utimesSync(file, t, t);
  };
  const inWin = writeJsonl(path.join(claudeRoot, '-proj-a', 'in.jsonl'), [user('x')]);
  const outWin = writeJsonl(path.join(claudeRoot, '-proj-a', 'out.jsonl'), [user('x')]);
  const observer = writeJsonl(path.join(claudeRoot, '-h--claude-mem-observer-sessions', 'obs.jsonl'), [user('x')]);
  const observerSuffixed = writeJsonl(path.join(claudeRoot, '-h--claude-mem-observer-sessions--3237', 'obs.jsonl'), [user('x')]);
  const sub = writeJsonl(path.join(claudeRoot, '-proj-a', 'subagents', 'nested.jsonl'), [user('x')]);
  const codex = writeJsonl(path.join(codexRoot, '2026', '11', '30', 'rollout-1.jsonl'), [
    { type: 'session_meta', payload: { cwd: '/work/my-repo', source: 'cli' } },
  ]);
  writeJsonl(path.join(codexRoot, '2026', '11', '30', 'notes.jsonl'), [user('x')]);
  set(inWin, '2026-11-30T12:00:00');
  set(outWin, '2026-11-20T12:00:00');
  set(observer, '2026-11-30T12:00:00');
  set(observerSuffixed, '2026-11-30T12:00:00');
  set(sub, '2026-11-30T12:00:00');
  set(codex, '2026-11-30T23:30:00');
  return { claudeRoot, codexRoot, inWin, observer, codex };
}

test('listSessionFiles: window filter, inclusive until, top-level only, codex project from cwd', () => {
  const t = fixtureTree();
  const files = reader.listSessionFiles({
    claudeRoot: t.claudeRoot,
    codexRoot: t.codexRoot,
    since: '2026-11-30',
    until: '2026-11-30',
    excludeProjects: ['-h--claude-mem-observer-sessions', '-h--claude-mem-observer-sessions--3237'],
  });
  const summary = files.map((f) => `${f.host}:${f.project}:${path.basename(f.file)}`).sort();
  assert.deepStrictEqual(summary, ['claude-code:-proj-a:in.jsonl', 'codex:my-repo:rollout-1.jsonl']);
});

test('listSessionFiles: without exclusion the observer project is listed', () => {
  const t = fixtureTree();
  const files = reader.listSessionFiles({ claudeRoot: t.claudeRoot, since: '2026-11-30', until: '2026-11-30' });
  assert.ok(files.some((f) => f.project === '-h--claude-mem-observer-sessions'));
});

test('redact: masks secrets and emails', () => {
  const text = 'key sk-abcdefghijklmnop1234 ghp_abcdefghijklmnopqrst1 AKIAABCDEFGHIJKLMNOP Bearer tok.en password=hunter2 a@b.io';
  const out = extract.redact(text);
  assert.strictEqual(out, 'key [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]');
});

const SECRET_CASES = [
  ['github fine-grained pat', 'a github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz b'],
  ['github oauth token', 'a gho_abcdefghijklmnopqrstuvwx b'],
  ['github server token', 'a ghs_abcdefghijklmnopqrstuvwx b'],
  ['github user token', 'a ghu_abcdefghijklmnopqrstuvwx b'],
  ['github refresh token', 'a ghr_abcdefghijklmnopqrstuvwx b'],
  ['slack token', 'a xoxb-1234567890-abcdefghij b'],
  ['pem block', 'a -----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY----- b'],
  ['jwt', 'a eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig_nature-1 b'],
  ['generic api_key assignment', 'a api_key: "abc123secretvalue" b'],
  ['generic token assignment', 'a token=abcdef b'],
  ['generic authorization header', 'a Authorization: Basic dXNlcjpwYXNz b'],
  ['aws secret assignment', 'a aws_secret_access_key=wJalrXUtnFEMI/K7MDENG b'],
  ['lowercase bearer', 'a bearer abc.def.ghi b'],
  ['basic auth value', 'a Basic dXNlcjpwYXNzd29yZA== b'],
  ['google api key', 'a AIzaSyA1234567890abcdefghijkl b'],
  ['stripe live key', 'a sk_live_abcdefghijklmnop b'],
  ['stripe test key', 'a sk_test_abcdefghijklmnop b'],
  ['npm token', 'a npm_abcdefghijklmnopqrstuvwx b'],
  ['short anthropic key', 'a sk-ant-abc b'],
];

for (const [name, text] of SECRET_CASES) {
  test(`redact: ${name}`, () => {
    const out = extract.redact(text);
    assert.strictEqual(out, 'a [REDACTED] b');
  });
}

test('redact: url credentials are masked but host stays', () => {
  const out = extract.redact('clone https://alice:s3cret@example.com/repo.git now');
  assert.strictEqual(out, 'clone https://[REDACTED]@example.com/repo.git now');
});

test('redact: unterminated pem block is masked to the end of the string', () => {
  const out = extract.redact('a -----BEGIN PRIVATE KEY-----\nMIIabc');
  assert.strictEqual(out, 'a [REDACTED]');
});

test('redact: a secret cut at the string end leaks nothing past its prefix', () => {
  const prefixes = ['sk-ant-api03-', 'sk-', 'ghp_', 'github_pat_', 'gho_', 'xoxb-', 'AKIA', 'AIza', 'npm_', 'eyJ'];
  for (const prefix of prefixes) {
    const secret = `${prefix}ZQXWVUTSRQ`;
    // Cut two characters past the class prefix, as a truncation would.
    const out = extract.redact(`${'x'.repeat(495)}${secret}`.slice(0, 495 + prefix.length + 2));
    assert.strictEqual(out, `${'x'.repeat(495)}[REDACTED]`, `prefix ${prefix}`);
  }
});

test('redact: boundary secret at offset 495 of a long tool error does not leak after the reader cap', () => {
  const secret = 'sk-ant-api03-ZQXWVUTSRQPONMLKJIHG';
  const file = writeJsonl(path.join(makeTempDir('dhpk-tr-'), 's.jsonl'), [
    user([{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: `${'x'.repeat(495)}${secret}${'y'.repeat(6000)}` }]),
  ]);
  const [event] = reader.readClaudeSession(file).events;
  const out = extract.redact(event.text).slice(0, 600);
  assert.ok(!out.includes('ZQXW'));
  assert.ok(!out.includes('api03'));
  assert.ok(out.includes('[REDACTED]'));
});

test('redact: a secret cut by the reader cap at 3995 is fully masked', () => {
  const file = writeJsonl(path.join(makeTempDir('dhpk-tr-'), 's.jsonl'), [
    user([{ type: 'tool_result', tool_use_id: 'b2', is_error: true, content: `${'x'.repeat(3995)}ghp_ZQXWVUTSRQPONMLKJIHGFEDCBA` }]),
  ]);
  const [event] = reader.readClaudeSession(file).events;
  assert.strictEqual(extract.redact(event.text), `${'x'.repeat(3995)}[REDACTED]`);
});

function cli(args) {
  return spawnSync(process.execPath, [extractPath, ...args], { encoding: 'utf8' });
}

test('extract.js: --since with trailing garbage exits 2', () => {
  assert.strictEqual(cli(['--since', '2026-11-30T99', '--until', '2026-11-30', '--out', '/tmp/x']).status, 2);
});

test('extract.js: an impossible calendar date exits 2', () => {
  assert.strictEqual(cli(['--since', '2026-13-45', '--until', '2026-11-30', '--out', '/tmp/x']).status, 2);
});

test('extract.js: since after until exits 2', () => {
  const result = cli(['--since', '2026-12-02', '--until', '2026-12-01', '--out', '/tmp/x']);
  assert.strictEqual(result.status, 2);
  assert.ok(/since/.test(result.stderr));
});

test('run: an unreadable session is counted and flagged on its session line', () => {
  const base = makeTempDir('dhpk-tr-unread-');
  const claudeRoot = path.join(base, 'claude');
  fs.mkdirSync(path.join(claudeRoot, '-proj-a', 'x.jsonl'), { recursive: true });
  const stamp = new Date('2026-11-30T12:00:00');
  fs.utimesSync(path.join(claudeRoot, '-proj-a', 'x.jsonl'), stamp, stamp);
  const out = path.join(base, 'o');
  const summary = extract.run({
    claudeRoot, codexRoot: path.join(base, 'none'), since: '2026-11-30', until: '2026-11-30',
    out, excludeProjects: [], maxExcerpt: 400,
  });
  assert.strictEqual(summary.skipped.unreadable, 1);
  const [session] = fs.readFileSync(path.join(out, 'sessions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(session.error, 'EISDIR');
});

test('run: --project also matches a claude dir whose encoded name ends with -project', () => {
  const t = fixtureTree();
  const out = path.join(makeTempDir('dhpk-tr-proj-'), 'o');
  const summary = extract.run({
    claudeRoot: t.claudeRoot, codexRoot: t.codexRoot, since: '2026-11-30', until: '2026-11-30',
    out, excludeProjects: [], maxExcerpt: 400, project: 'proj-a',
  });
  assert.strictEqual(summary.sessions, 1);
});

test('extract.js: --project with no matches warns on stderr', () => {
  const t = fixtureTree();
  const out = path.join(makeTempDir('dhpk-tr-proj-'), 'o');
  const result = cli([
    '--since', '2026-11-30', '--until', '2026-11-30', '--out', out, '--project', 'nonesuch',
    '--claude-root', t.claudeRoot, '--codex-root', t.codexRoot,
  ]);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(/no sessions/i.test(result.stderr));
});

test('extract.js: output files are mode 0600', () => {
  const t = fixtureTree();
  const out = path.join(makeTempDir('dhpk-tr-mode-'), 'o');
  const result = cli([
    '--since', '2026-11-30', '--until', '2026-11-30', '--out', out,
    '--claude-root', t.claudeRoot, '--codex-root', t.codexRoot,
  ]);
  assert.strictEqual(result.status, 0, result.stderr);
  for (const name of ['sessions.jsonl', 'candidates.jsonl']) {
    assert.strictEqual(fs.statSync(path.join(out, name)).mode & 0o777, 0o600);
  }
});

test('SIGNALS: bare single characters no longer match, phrases do', () => {
  const names = (text) => extract.SIGNALS.filter((s) => s.re.test(text)).map((s) => s.name);
  assert.deepStrictEqual(names('別'), []);
  assert.deepStrictEqual(names('錯'), []);
  assert.deepStrictEqual(names('停'), []);
  assert.ok(names('別再這樣').includes('negation'));
  assert.ok(names('不要這樣').includes('negation'));
  assert.ok(names('不對').includes('wrong'));
  assert.ok(names('搞錯了').includes('wrong'));
  assert.ok(names('先停').includes('stop'));
  assert.ok(names('停止').includes('stop'));
});

test('parseArgs: accepts --flag=value and --flag value forms', () => {
  const a = extract.parseArgs(['--since=2026-11-01', '--until', '2026-11-30', '--out=/tmp/x', '--project=-proj-a']);
  assert.strictEqual(a.since, '2026-11-01');
  assert.strictEqual(a.until, '2026-11-30');
  assert.strictEqual(a.out, '/tmp/x');
  assert.strictEqual(a.project, '-proj-a');
});

test('run: --project keeps only that project', () => {
  const t = fixtureTree();
  const out = path.join(makeTempDir('dhpk-tr-proj-'), 'o');
  const summary = extract.run({
    claudeRoot: t.claudeRoot, codexRoot: t.codexRoot, since: '2026-11-30', until: '2026-11-30',
    out, excludeProjects: [], maxExcerpt: 400, project: 'my-repo',
  });
  const sessions = fs.readFileSync(path.join(out, 'sessions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(sessions.map((s) => s.project), ['my-repo']);
  assert.strictEqual(summary.sessions, 1);
});

test('extract.js end to end: candidates, redaction, summary, observer excluded', () => {
  const t = fixtureTree();
  writeJsonl(t.inWin, [
    user('please do not use the subagent again, token sk-abcdefghijklmnop1234'),
    user('a perfectly calm request'),
    assistant([{ type: 'tool_use', id: 'a1', name: 'Agent', input: { subagent_type: 'x' } }]),
    user([{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'failed with Bearer abc123' }]),
    user('你忘了提醒我'),
  ]);
  fs.utimesSync(t.inWin, new Date('2026-11-30T12:00:00'), new Date('2026-11-30T12:00:00'));
  const out = path.join(makeTempDir('dhpk-tr-out-'), 'o');
  const result = spawnSync(process.execPath, [
    extractPath, '--since', '2026-11-30', '--until', '2026-11-30', '--out', out,
    '--claude-root', t.claudeRoot, '--codex-root', t.codexRoot,
  ], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.strictEqual(summary.sessions, 2);
  const candidates = fs.readFileSync(path.join(out, 'candidates.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(candidates.length, 3);
  assert.strictEqual(summary.candidates, 3);
  const [first, second, third] = candidates;
  assert.ok(first.signals.includes('subagent'));
  assert.ok(!first.text.includes('sk-abc'));
  assert.ok(first.text.includes('[REDACTED]'));
  assert.strictEqual(first.prevAgentCalls, 0);
  assert.strictEqual(second.kind, 'tool_error');
  assert.strictEqual(second.prevAgentCalls, 1);
  assert.ok(!second.text.includes('abc123'));
  assert.ok(third.signals.includes('forgot') && third.signals.includes('remind'));
  const sessions = fs.readFileSync(path.join(out, 'sessions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(sessions.every((s) => !s.project.includes('claude-mem-observer-sessions')));
});

test('extract.js: a missing required option exits 2', () => {
  const result = spawnSync(process.execPath, [extractPath, '--since', '2026-11-30'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2);
});

test('extract.js: --max-excerpt truncates after redaction', () => {
  const t = fixtureTree();
  writeJsonl(t.inWin, [user('stop 1234567890')]);
  fs.utimesSync(t.inWin, new Date('2026-11-30T12:00:00'), new Date('2026-11-30T12:00:00'));
  const out = path.join(makeTempDir('dhpk-tr-out-'), 'o');
  const result = spawnSync(process.execPath, [
    extractPath, '--since', '2026-11-30', '--until', '2026-11-30', '--out', out, '--max-excerpt', '6',
    '--claude-root', t.claudeRoot, '--codex-root', t.codexRoot,
  ], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  const [candidate] = fs.readFileSync(path.join(out, 'candidates.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(candidate.text, 'stop 1');
});

const NOV = '2026-11-29T10:00:00.000Z';
const DEC = '2026-12-02T10:00:00.000Z';
const CWD = '/test/project';
const AMBIGUOUS = 'ambiguous read target';
const INSPECTION = 'credential inspection failure';

function assistantTurn(id, content = [], cwd = CWD, timestamp = NOV) {
  return { type: 'assistant', cwd, timestamp, message: { id, role: 'assistant', content } };
}

function use(id, name, input) {
  return { type: 'tool_use', id, name, input };
}

function result(id, content = 'ok', { failed = false, timestamp = NOV, cwd = CWD } = {}) {
  return { type: 'user', cwd, timestamp, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: id, is_error: failed, content },
  ] } };
}

function denied(id, reason, options = {}) {
  return result(id, `<tool_use_error>PreToolUse:Bash hook error: [bash-guard] blocked: ${reason}; check the input.</tool_use_error>`, {
    failed: true, ...options,
  });
}

function block(id, target, { message = target ? `${AMBIGUOUS}: target '${target}'` : `${INSPECTION}: git listing failed`, command = 'cat docs/file.md', cwd = CWD } = {}) {
  return [assistantTurn(id, [use(id, 'Bash', { command })], cwd), denied(id, message, { cwd })];
}

function retry(id, name, input, options = {}) {
  return [assistantTurn(id, [use(id, name, input)], options.cwd, options.timestamp), result(id, 'ok', options)];
}

function guardFixture() {
  const root = makeTempDir('dhpk-guard-block-');
  const claude = path.join(root, 'claude');
  return {
    write(file, rows, mtime = NOV) {
      const dest = path.join(claude, file);
      writeJsonl(dest, rows);
      fs.utimesSync(dest, new Date(mtime), new Date(mtime));
    },
    extract(month = '11', extraArgs = []) {
      const out = path.join(root, 'out');
      const cli = spawnSync(process.execPath, [extractPath,
        '--since', `2026-${month}-01`, '--until', `2026-${month}-30`,
        '--claude-root', claude, '--codex-root', path.join(root, 'codex'),
        '--out', out, ...extraArgs,
      ], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
      assert.strictEqual(cli.status, 0, cli.stderr);
      const raw = fs.readFileSync(path.join(out, 'candidates.jsonl'), 'utf8');
      const candidates = raw.trim() ? raw.trim().split('\n').map(line => JSON.parse(line)) : [];
      const blocks = candidates.filter(row => row.guardBlock);
      return { summary: JSON.parse(cli.stdout), raw, candidates, blocks };
    },
  };
}

test('deduplicates across files and months and keeps the earliest source for pairing', () => {
  const tree = guardFixture();
  tree.write('-selected/original.jsonl', [
    ...block('b1', 'docs/*.md'),
    ...retry('parent-search', 'Grep', { pattern: 'needle', path: 'docs' }, { timestamp: DEC }),
    denied('b1', `${AMBIGUOUS}: target 'docs/*.md'`, { timestamp: DEC }),
    result('ordinary-dec', 'ordinary December error', { failed: true, timestamp: DEC }),
  ], DEC);
  tree.write('-selected/copied.jsonl', [
    assistantTurn('copy', [use('b1', 'Bash', { command: 'cat docs/file.md' })]),
    denied('b1', `${AMBIGUOUS}: target 'docs/*.md'`, { timestamp: '2026-11-30T08:00:00Z' }),
    result('ordinary-nov', 'ordinary November error', { failed: true }),
  ]);
  tree.write('-other/excluded.jsonl', [
    assistantTurn('older-copy', [use('b1', 'Bash', { command: 'cat docs/file.md' })]),
    denied('b1', `${AMBIGUOUS}: target 'docs/*.md'`, { timestamp: '2026-10-20T08:00:00Z' }),
  ]);
  tree.write('-selected/subagents/nested.jsonl', block('nested', 'docs/nested.md'));

  const november = tree.extract('11', ['--project', 'selected']);
  assert.deepStrictEqual(november.blocks.map(row => [row.sessionId, row.kind, row.ts, row.guardBlock]), [[
    'original', 'tool_error', NOV,
    { callId: 'b1', reason: AMBIGUOUS, target: 'docs/*.md', outcome: 'recovered', recoveryTurns: 1 },
  ]]);
  assert.deepStrictEqual(november.candidates.filter(row => !row.guardBlock).map(row => row.text), ['ordinary November error']);
  const december = tree.extract('12', ['--project', 'selected']);
  assert.deepStrictEqual(december.summary.guardBlocks, { total: 0, sessions: 0, byReason: {} });
  assert.deepStrictEqual(december.candidates.map(row => row.text), ['ordinary December error']);
  assert.deepStrictEqual(tree.extract().blocks, []);
  assert.strictEqual(tree.extract('11', ['--exclude-project', '-other']).blocks.length, 1);
});

test('ties preserve session sort order and first denial within the file', () => {
  const tree = guardFixture();
  tree.write('-selected/a.jsonl', [
    ...block('tie', 'docs/first.md'),
    denied('tie', `${AMBIGUOUS}: target 'docs/second.md'`),
  ]);
  tree.write('-selected/b.jsonl', [
    ...block('tie', 'docs/first.md'),
    ...retry('only-in-copy', 'Read', { file_path: 'docs/first.md' }),
  ]);
  const { blocks } = tree.extract();
  assert.deepStrictEqual(blocks.map(row => [row.sessionId, row.guardBlock.target, row.guardBlock.outcome]), [
    ['a', 'docs/first.md', 'abandoned'],
  ]);
});

test('matches successful reads by path across tools without using shell output or unrelated compound operands', () => {
  const tree = guardFixture();
  const cases = [
    ['read', 'docs/*.md', 'Read', { file_path: '/test/project/docs/guide.md' }, 'recovered'],
    ['glob', 'docs/deep/guide.md', 'Glob', { path: '/test/project/docs', pattern: '**/*.md' }, 'recovered'],
    ['glob-default', 'docs/guide.md', 'Glob', { pattern: 'docs/*.md' }, 'recovered'],
    ['grep', 'docs/*.md', 'Grep', { path: './docs/../docs', pattern: 'needle' }, 'recovered'],
    ['grep-default', 'docs/guide.md', 'Grep', { pattern: 'needle' }, 'recovered'],
    ['bash', 'docs/a file.md', 'Bash', { command: "cat -- 'docs/a file.md'" }, 'recovered'],
    ['bash-grep', 'docs/guide.md', 'Bash', { command: "cd docs && rg -n 'a needle' -- ." }, 'recovered'],
    ['bash-find', 'docs/guide.md', 'Bash', { command: "rg --files docs" }, 'recovered'],
    ['git-grep', 'docs/guide.md', 'Bash', { command: "git -C docs grep -n needle -- ." }, 'recovered'],
    ['git-ref', 'docs/guide.md', 'Bash', { command: "git grep -n needle latest" }, 'abandoned'],
    ['shell-pattern', 'docs/guide.md', 'Bash', { command: "rg -e docs/guide.md other" }, 'abandoned'],
    ['shell-output', 'docs/guide.md', 'Bash', { command: "printf 'docs/guide.md'" }, 'abandoned'],
    ['shell-redirect', 'docs/guide.md', 'Bash', { command: 'cat other.md > docs/guide.md' }, 'abandoned'],
    ['shell-variable', 'docs/guide.md', 'Bash', { command: 'cat "$DYNAMIC_FILE"' }, 'abandoned'],
    ['shell-literal-star', 'docs/*.md', 'Bash', { command: "cat 'docs/*.md'" }, 'abandoned'],
    ['compound', 'docs/real.md', 'Read', { file_path: 'docs/other.md' }, 'abandoned'],
    ['parent-prefix', 'docs/file.md', 'Grep', { path: '/test/proj', pattern: 'needle' }, 'abandoned'],
    ['directory-cwd', 'docs/file.md', 'Read', { file_path: 'docs/file.md' }, 'abandoned', '/test/other'],
    ['failed-read', 'docs/file.md', 'Read', { file_path: 'docs/file.md' }, 'abandoned', CWD, true],
    ['target-missing', null, 'Read', { file_path: 'docs/file.md' }, 'unmatched'],
  ];
  for (const [id, target, name, input, , cwd, failed] of cases) {
    tree.write(`-selected/${id}.jsonl`, [
      ...block(id, target, { command: target === null ? 'git status' : 'cat docs/other.md && cat docs/real.md' }),
      ...retry(`retry-${id}`, name, input, { cwd, failed }),
    ]);
  }
  const { blocks } = tree.extract();
  assert.deepStrictEqual(
    Object.fromEntries(blocks.map(row => [row.guardBlock.callId, [row.guardBlock.outcome, row.guardBlock.recoveryTurns]])),
    Object.fromEntries(cases.map(([id, , , , outcome]) => [id, [outcome, outcome === 'recovered' ? 1 : null]])),
  );
});

test('merges split assistant batches and measures exactly five subsequent turns', () => {
  const tree = guardFixture();
  tree.write('-selected/batch.jsonl', [
    ...block('batch', 'docs/guide.md'),
    assistantTurn('batch', [use('sibling', 'Read', { file_path: 'docs/guide.md' })]),
    result('sibling'),
    assistantTurn('batch', [{ type: 'text', text: 'another segment of the same reply' }]),
  ]);
  for (const distance of [5, 6]) {
    const id = `turn-${distance}`;
    tree.write(`-selected/${id}.jsonl`, [
      ...block(id, 'docs/guide.md'),
      ...Array.from({ length: distance - 1 }, (_, i) => [
        assistantTurn(`later-${i}`), assistantTurn(`later-${i}`),
      ]).flat(),
      ...retry(`retry-${distance}`, 'Read', { file_path: 'docs/guide.md' }),
    ]);
  }
  const { blocks } = tree.extract();
  assert.deepStrictEqual(
    blocks.map(row => [row.guardBlock.callId, row.guardBlock.outcome, row.guardBlock.recoveryTurns]),
    [['batch', 'abandoned', null], ['turn-5', 'recovered', 5], ['turn-6', 'abandoned', null]],
  );
});

test('retry success takes precedence and per-reason totals reconcile with masked candidate rows', () => {
  const tree = guardFixture();
  const fakePath = 'docs/synthetic@example.test.md';
  tree.write('-selected/a.jsonl', [
    ...block('b1', fakePath),
    ...block('b2', `./${fakePath}`),
    ...retry('read', 'Read', { file_path: fakePath }),
    ...block('b3', 'docs/second.md'),
    ...block('b4', 'docs/second.md'),
    ...block('b5', null, { command: 'git status' }),
  ]);
  tree.write('-selected/b.jsonl', [
    ...block('b6', 'docs/third.md'),
    ...retry('read-2', 'Read', { file_path: 'docs/third.md' }),
    assistantTurn('other-tool', [use('not-bash', 'Read', { file_path: 'x' })]),
    denied('not-bash', `${AMBIGUOUS}: target 'x'`),
  ]);

  const { summary, blocks, raw, candidates } = tree.extract();
  assert.deepStrictEqual(summary.guardBlocks, {
    total: 6,
    sessions: 2,
    byReason: {
      [AMBIGUOUS]: { total: 5, recovered: 3, 're-blocked': 1, abandoned: 1, unmatched: 0, recoveryTurnsTotal: 4, recoveryTurnsMedian: 1 },
      [INSPECTION]: { total: 1, recovered: 0, 're-blocked': 0, abandoned: 0, unmatched: 1, recoveryTurnsTotal: 0, recoveryTurnsMedian: null },
    },
  });
  assert.deepStrictEqual(blocks.map(row => row.guardBlock.outcome), [
    'recovered', 'recovered', 're-blocked', 'abandoned', 'unmatched', 'recovered',
  ]);
  assert.strictEqual(candidates.length, 7);
  assert.ok(blocks[0].guardBlock.target.includes('[REDACTED]'));
  assert.ok(!raw.includes('synthetic@example.test'));
  for (const reason of Object.keys(summary.guardBlocks.byReason)) {
    const perReason = summary.guardBlocks.byReason[reason];
    assert.strictEqual(perReason.total, perReason.recovered + perReason['re-blocked'] + perReason.abandoned + perReason.unmatched);
    assert.strictEqual(perReason.total, blocks.filter(row => row.guardBlock.reason === reason).length);
  }
});

test('derives the read target from the blocked call when the refusal names none', () => {
  const tree = guardFixture();
  const recursive = 'recursive read without credential exclusions: git listing needs a known working directory; '
    + 'run git as the first word without cd, pushd, popd, eval, source, or a wrapper such as env or timeout '
    + 'in the same command; select another repository with git -C <literal-path>.';
  const cdGrep = 'cd /repo && git grep -n x -- docs';
  const opts = (command, message = recursive) => ({ message, command });
  tree.write('-selected/recovered.jsonl', [
    ...block('recovered', null, opts(cdGrep)),
    assistantTurn('pause'),
    ...retry('fixed', 'Bash', { command: 'git -C /repo grep -n x -- docs' }),
  ]);
  tree.write('-selected/abandoned.jsonl', [...block('abandoned', null, opts(cdGrep))]);
  tree.write('-selected/reblocked.jsonl', [
    ...block('reblocked', null, opts(cdGrep)),
    ...block('reblocked-again', null, opts(cdGrep)),
  ]);
  tree.write('-selected/any-target.jsonl', [
    ...block('any-target', null, opts('cat /repo/a.md && cat /repo/b.md')),
    ...retry('second-only', 'Read', { file_path: '/repo/b.md' }),
  ]);
  tree.write('-selected/no-reader.jsonl', [
    ...block('no-reader', null, opts('git status', 'unsupported shell syntax: command substitution')),
    ...retry('unrelated', 'Read', { file_path: '/repo/docs/a.md' }),
  ]);
  // Only read-related reasons derive a target from the blocked call.
  tree.write('-selected/other-reason.jsonl', [
    ...block('other-reason', null, opts('cat /repo/a.md', 'unsupported shell syntax: command substitution')),
    ...retry('would-match', 'Read', { file_path: '/repo/a.md' }),
  ]);
  const { blocks, summary } = tree.extract();
  const outcomes = Object.fromEntries(blocks.map(row => [
    row.guardBlock.callId, [row.guardBlock.outcome, row.guardBlock.recoveryTurns],
  ]));
  assert.deepStrictEqual(outcomes, {
    recovered: ['recovered', 2],
    abandoned: ['abandoned', null],
    reblocked: ['re-blocked', null],
    'reblocked-again': ['abandoned', null],
    'any-target': ['recovered', 1],
    'no-reader': ['unmatched', null],
    'other-reason': ['unmatched', null],
  });
  assert.deepStrictEqual(
    Object.keys(summary.guardBlocks.byReason['recursive read without credential exclusions']).sort(),
    ['abandoned', 're-blocked', 'recovered', 'recoveryTurnsMedian', 'recoveryTurnsTotal', 'total', 'unmatched'],
  );
});

test('readTargets: splits compound shell lines, tracks cwd and simple variables', () => {
  const { readTargets } = require(path.join(root, 'skills', 'lesson-learn', 'scripts', 'lib', 'read-targets.js'));
  const targets = command => readTargets({ name: 'Bash', input: { command }, cwd: '/test/project' })
    .map(read => read.path);
  const cases = [
    ['cd /repo; git diff -- a.md | tail -5', ['/repo/a.md']],
    ['cd /repo && git grep -n x -- docs ; ls | head', ['/repo/docs']],
    ['W=/repo; cd $W; cat a.md', ['/repo/a.md']],
    ['W=/repo\ncd ${W}/sub\ncat a.md', ['/repo/sub/a.md']],
    ["python3 - <<'E'\nopen('x')\nE\ncat /repo/b.md", ['/repo/b.md']],
    ['cat <<-EOF\ncat /repo/hidden.md\nEOF\ncat /repo/b.md', ['/repo/b.md']],
    ['cd "$X"; cat a.md', []],
    ['cd "$X"; cat /repo/abs.md', ['/repo/abs.md']],
    ['cat a.md; ((broken; cat /repo/c.md', ['/test/project/a.md', '/repo/c.md']],
    ["grep -n ';' /repo/d.md | head", ['/repo/d.md']],
    // Only segments that must have run are credited: not those after `||`.
    ['cat /repo/e.md || cat /repo/f.md', ['/repo/e.md']],
    ['cat /repo/e.md && cat /repo/f.md | head', ['/repo/e.md', '/repo/f.md']],
    ['cat /repo/e.md; cat /repo/f.md', ['/repo/e.md', '/repo/f.md']],
    ['cat /repo/e.md ||\n cat /repo/f.md', ['/repo/e.md']],
    ['cd /repo || cd /other; cat a.md', []],
    ['cat a.md \\\n b.md', ['/test/project/a.md', '/test/project/b.md']],
    ['git grep -n x \\\n -- docs', ['/test/project/docs']],
    ['cd /repo; cd -; cat a.md', []],
    ['W=/old; W=$(pwd); cat $W/a.md', []],
    ['W=/old; export W=$X; cat $W/a.md', []],
    ['W=/old; unset W; cat $W/a.md', []],
    ['W=/old; read W; cat $W/a.md', []],
    ["cat <<\\EOF\ncat /repo/hidden.md\nEOF\ncat /repo/b.md", ['/repo/b.md']],
    ['cat <<EOF\nbody\n  EOF\ncat /repo/hidden.md\nEOF\ncat /repo/b.md', ['/repo/b.md']],
    ['cat <<-EOF\n\tcat /repo/hidden.md\n\tEOF\ncat /repo/b.md', ['/repo/b.md']],
    ['W=/repo; cat "\\$W/a.md"', []],
    ['W=/repo; cat "$W/a.md"', ['/repo/a.md']],
    ['cat /r/f#1.md', ['/r/f#1.md']],
    ['cat /r/a.md # cat /r/c.md', ['/r/a.md']],
  ];
  for (const [command, expected] of cases) assert.deepStrictEqual(targets(command), expected, command);
});

test('uses the mean of the middle distances for an even median', () => {
  const tree = guardFixture();
  tree.write('-selected/a.jsonl', [
    ...block('b1', 'docs/file.md'),
    assistantTurn('delay'),
    ...block('b2', 'docs/file.md'),
    ...retry('r1', 'Read', { file_path: 'docs/file.md' }),
  ]);
  const reason = tree.extract().summary.guardBlocks?.byReason[AMBIGUOUS];
  assert.strictEqual(reason?.recoveryTurnsTotal, 4);
  assert.strictEqual(reason.recoveryTurnsMedian, 2);
});

test('recognizes historical Bash hook wrappers and pairs escaped and repeated dynamic targets', () => {
  const tree = guardFixture();
  const hook = '/synthetic/path/' + 'x'.repeat(110) + '/pre-bash-dispatch.sh';
  const message = 'PreToolUse:Bash hook error: [bash ' + hook + ']: '
    + "[bash-guard] blocked: ambiguous read target: target 'docs/\\U00020000.md'";
  tree.write('-selected/a.jsonl', [
    assistantTurn('escaped', [use('escaped', 'Bash', { command: 'cat docs/*.md' })]),
    result('escaped', [{ type: 'text', text: message }], { failed: true }),
    ...retry('read', 'Read', { file_path: 'docs/\u{20000}.md' }),
    ...block('dynamic', 'docs/$TOPIC.md'),
    ...block('dynamic-again', 'docs/$TOPIC.md'),
  ]);
  const { blocks } = tree.extract();
  assert.deepStrictEqual(blocks.map(row => [row.guardBlock.target, row.guardBlock.outcome]), [
    ['docs/\u{20000}.md', 'recovered'],
    ['docs/$TOPIC.md', 're-blocked'],
    ['docs/$TOPIC.md', 'abandoned'],
  ]);
});

test('extract.js: --session extracts one Claude or Codex session by exact id or prefix/suffix without --since/--until', () => {
  const base = makeTempDir('dhpk-tr-sess-');
  const claudeRoot = path.join(base, 'claude');
  const codexRoot = path.join(base, 'codex');
  writeJsonl(path.join(claudeRoot, '-proj-a', 'abc12345-dead-beef.jsonl'), [
    user('please do not use token sk-abcdefghijklmnop1234 again'),
    ...block('b1', 'docs/*.md'),
  ]);
  writeJsonl(path.join(claudeRoot, '-proj-a', 'other9999-session.jsonl'), [
    user('stop doing this wrong thing'),
  ]);
  writeJsonl(path.join(codexRoot, '2026', '11', '30', 'rollout-2026-11-30T10-00-00-xyz98765.jsonl'), [
    { type: 'session_meta', payload: { cwd: '/work/my-repo', source: 'cli' } },
    codexMsg('user', ['why did this fail again']),
  ]);

  const outExact = path.join(base, 'out-exact');
  const exact = cli([
    '--session', 'abc12345-dead-beef', '--out', outExact,
    '--claude-root', claudeRoot, '--codex-root', codexRoot,
  ]);
  assert.strictEqual(exact.status, 0, exact.stderr);
  const exactSummary = JSON.parse(exact.stdout);
  assert.strictEqual(exactSummary.sessions, 1);
  assert.strictEqual(exactSummary.candidates, 2);
  assert.strictEqual(exactSummary.guardBlocks.total, 1);
  const candidatesText = fs.readFileSync(path.join(outExact, 'candidates.jsonl'), 'utf8');
  assert.match(candidatesText, /\[REDACTED\]/);
  assert.doesNotMatch(candidatesText, /sk-abcdefghijklmnop1234/);

  const outPrefix = path.join(base, 'out-prefix');
  const prefix = cli([
    '--session', 'abc12345', '--out', outPrefix,
    '--claude-root', claudeRoot, '--codex-root', codexRoot,
  ]);
  assert.strictEqual(prefix.status, 0, prefix.stderr);
  assert.strictEqual(JSON.parse(prefix.stdout).sessions, 1);

  const outCodex = path.join(base, 'out-codex');
  const codexRes = cli([
    '--session', 'xyz98765', '--out', outCodex,
    '--claude-root', claudeRoot, '--codex-root', codexRoot,
  ]);
  assert.strictEqual(codexRes.status, 0, codexRes.stderr);
  const codexSummary = JSON.parse(codexRes.stdout);
  assert.strictEqual(codexSummary.sessions, 1);
  assert.strictEqual(codexSummary.candidates, 1);
});

test('extract.js: --session validation rejects --since/--until and current', () => {
  const withSince = cli(['--session', 'abc12345', '--since', '2026-11-30', '--out', '/tmp/x']);
  assert.strictEqual(withSince.status, 2);
  assert.match(withSince.stderr, /cannot be combined/);

  const withUntil = cli(['--session', 'abc12345', '--until', '2026-11-30', '--out', '/tmp/x']);
  assert.strictEqual(withUntil.status, 2);
  assert.match(withUntil.stderr, /cannot be combined/);

  const current = cli(['--session', 'current', '--out', '/tmp/x']);
  assert.strictEqual(current.status, 2);
  assert.match(current.stderr, /active conversation/);
});

test('extract.js: --session with no matches exits 0 and warns on stderr', () => {
  const t = fixtureTree();
  const out = path.join(makeTempDir('dhpk-tr-sess-none-'), 'o');
  const result = cli([
    '--session', 'nonexistent-id', '--out', out,
    '--claude-root', t.claudeRoot, '--codex-root', t.codexRoot,
  ]);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).sessions, 0);
  assert.match(result.stderr, /no sessions matched --session/);
});

run('transcript-reader');
