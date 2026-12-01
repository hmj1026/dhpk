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

run('transcript-reader');
