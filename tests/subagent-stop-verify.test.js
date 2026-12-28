'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkRepo, rmRepo, sessionsDir, runHook, mkRepo: mkRepoRaw, runHook: runHookRaw } = require('./_lib/hookharness');

// --- subagent stop verify ---

// Coverage for subagent-stop-verify.sh (SubagentStop hook).
//
// The Review Sentinel auto-clear/reviewer-verification machinery this hook
// used to run was retired with the rest of Sentinel (#376/#377). What
// remains: the dispatch log and the advisory for an interrupted subagent.

const HOOK = 'subagent-stop-verify.sh';

test('an uninterrupted subagent stop is silent', () => {
  const repo = mkRepo();
  try {
    const res = runHook(HOOK, { payload: { agent_type: 'dhpk:architect' }, projectDir: repo });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '', `expected silent stdout, got: ${res.stdout}`);
  } finally {
    rmRepo(repo);
  }
});

// --- dispatch log (model/effort retrievable after the fact, zero context output) ---

const LOG_NAME = 'subagent-dispatch.jsonl';

function readLog(repo) {
  const file = path.join(sessionsDir(repo), LOG_NAME);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

function writeTranscript(dir, lines) {
  const file = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const assistant = (model) => JSON.stringify({ type: 'assistant', message: { model, content: [] } });

test('dispatch log records the LAST assistant model, tolerates malformed lines, emits nothing', () => {
  const repo = mkRepo();
  try {
    const transcript = writeTranscript(repo, [
      assistant('claude-haiku-4-5'),
      '{not json',
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      assistant('claude-sonnet-5-5'),
      'also {{ broken',
    ]);
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:architect', agent_id: 'a1', agent_transcript_path: transcript, effort: 'high' },
      projectDir: repo,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '');
    assert.strictEqual(res.stderr, '');
    const recs = readLog(repo);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].model, 'claude-sonnet-5-5');
    assert.strictEqual(recs[0].model_source, 'agent_transcript');
    assert.strictEqual(recs[0].agent_type, 'dhpk:architect');
    assert.strictEqual(recs[0].agent_id, 'a1');
    assert.strictEqual(recs[0].effort, 'high');
    assert.strictEqual(recs[0].effort_source, 'hook_input');
    assert.ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(recs[0].ts), recs[0].ts);
  } finally {
    rmRepo(repo);
  }
});

test('dispatch log: missing transcript path yields model null and exit 0', () => {
  const repo = mkRepo();
  try {
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:architect', agent_id: 'a2', agent_transcript_path: path.join(repo, 'nope.jsonl') },
      projectDir: repo,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '');
    assert.strictEqual(res.stderr, '');
    const recs = readLog(repo);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].model, null);
  } finally {
    rmRepo(repo);
  }
});

test('dispatch log: host effort object {level} is recorded as its level string', () => {
  const repo = mkRepo();
  try {
    runHook(HOOK, { payload: { agent_type: 'dhpk:planner', agent_id: 'a5', effort: { level: 'xhigh' } }, projectDir: repo });
    const [rec] = readLog(repo);
    assert.strictEqual(rec.effort, 'xhigh');
    assert.strictEqual(rec.effort_source, 'hook_input');
  } finally {
    rmRepo(repo);
  }
});

test('dispatch log: effort object without a level is null with null source', () => {
  const repo = mkRepo();
  try {
    runHook(HOOK, { payload: { agent_type: 'dhpk:planner', agent_id: 'a6', effort: {} }, projectDir: repo });
    const [rec] = readLog(repo);
    assert.strictEqual(rec.effort, null);
    assert.strictEqual(rec.effort_source, null);
  } finally {
    rmRepo(repo);
  }
});

test('dispatch log: absent effort is null with null source', () => {
  const repo = mkRepo();
  try {
    runHook(HOOK, { payload: { agent_type: 'dhpk:architect', agent_id: 'a3' }, projectDir: repo });
    const [rec] = readLog(repo);
    assert.strictEqual(rec.effort, null);
    assert.strictEqual(rec.effort_source, null);
  } finally {
    rmRepo(repo);
  }
});

test('dispatch log rotates to .1 when larger than 1MB', () => {
  const repo = mkRepo();
  try {
    const sess = sessionsDir(repo);
    fs.mkdirSync(sess, { recursive: true });
    fs.writeFileSync(path.join(sess, LOG_NAME), 'x'.repeat(1100000) + '\n');
    runHook(HOOK, { payload: { agent_type: 'dhpk:architect', agent_id: 'r1' }, projectDir: repo });
    assert.ok(fs.existsSync(path.join(sess, LOG_NAME + '.1')));
    const recs = readLog(repo);
    assert.strictEqual(recs.length, 1);
    assert.strictEqual(recs[0].agent_id, 'r1');
  } finally {
    rmRepo(repo);
  }
});

// --- chain fallbacks + no-jq degradation ---

test('subagent_type (legacy field) still names the subagent; log agent_type stays null', () => {
  const repo = mkRepo();
  try {
    const res = runHook(HOOK, {
      payload: { subagent_type: 'dhpk:fast-worker', agent_id: 'c1', last_assistant_message: 'Credit balance is too low' },
      projectDir: repo,
    });
    assertInterruptAdvisory(res, 'api_error', 'dhpk:fast-worker', 'c1');
    const [rec] = readLog(repo);
    assert.strictEqual(rec.agent_type, null);
    assert.strictEqual(rec.agent_id, 'c1');
  } finally {
    rmRepo(repo);
  }
});

test('tool_input that is not an object does not break the hook or the log', () => {
  const repo = mkRepo();
  try {
    const res = runHook(HOOK, { payload: { tool_input: 'oops', agent_id: 'c2' }, projectDir: repo });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '');
    assert.strictEqual(readLog(repo).length, 1);
  } finally {
    rmRepo(repo);
  }
});

test('empty agent_type falls through to the next candidate (subagent_type)', () => {
  const repo = mkRepo();
  try {
    const res = runHook(HOOK, {
      payload: { agent_type: '', subagent_type: 'fast-worker', agent_id: 'e1', last_assistant_message: 'Credit balance is too low' },
      projectDir: repo,
    });
    assertInterruptAdvisory(res, 'api_error', 'fast-worker', 'e1');
  } finally {
    rmRepo(repo);
  }
});

test('a unit-separator or newline inside agent_type cannot shift log fields', () => {
  const repo = mkRepo();
  try {
    runHook(HOOK, { payload: { agent_type: 'dhpk:fast-worker\u001fjunk', agent_id: 'i1' }, projectDir: repo });
    runHook(HOOK, { payload: { agent_type: 'dhpk:fast-worker\nx' }, projectDir: repo });
    const recs = readLog(repo);
    assert.strictEqual(recs[0].agent_id, 'i1');
  } finally {
    rmRepo(repo);
  }
});

// PATH made of every executable on the current PATH except jq.
function mkNoJqBin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-nojq-'));
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (n === 'jq') continue;
      try { fs.symlinkSync(path.join(d, n), path.join(dir, n)); } catch { /* first PATH entry wins */ }
    }
  }
  return dir;
}

test('without jq: exit 0, silent, and no dispatch log is written', () => {
  const repo = mkRepo();
  const bin = mkNoJqBin();
  try {
    const sess = sessionsDir(repo);
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:fast-worker', agent_id: 'n1' },
      projectDir: repo,
      env: { PATH: bin },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '');
    assert.ok(!fs.existsSync(path.join(sess, LOG_NAME)), 'log needs jq and is skipped silently');
  } finally {
    rmRepo(repo);
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

// --- interruption advisory (host-generated notice instead of a real result) ---

function assertInterruptAdvisory(res, kind, atype, aid) {
  assert.strictEqual(res.status, 0, res.stderr);
  const out = res.stdout.trim();
  assert.strictEqual(out.split('\n').length, 1, `expected one JSON line, got: ${res.stdout}`);
  const obj = JSON.parse(out);
  assert.deepStrictEqual(Object.keys(obj), ['systemMessage']);
  assert.ok(!/"decision"|"block"/.test(out), out);
  assert.strictEqual(obj.systemMessage,
    `dhpk: subagent ${atype} (${aid}) INTERRUPTED (${kind}) — not a result; partial edits may be on disk; inspect its assigned files (git status/diff) before re-dispatch.`);
}

const interruptCases = [
  ["You've hit your 5-hour limit · resets 4pm (Asia/Taipei)", 'rate_limit_5h'],
  ["You've hit your weekly limit · resets 12pm (Asia/Taipei)", 'rate_limit_weekly'],
  ["You've hit your limit · resets 4pm", 'rate_limit'],
  ['Please run /login · API Error: 403 Attention Required! | Cloudflare', 'auth'],
  ['API Error: 429 too many requests', 'api_error'],
  ['Credit balance is too low', 'api_error'],
];

for (const [msg, kind] of interruptCases) {
  test(`interrupt advisory: last_assistant_message "${msg.slice(0, 28)}" -> ${kind}`, () => {
    const repo = mkRepo();
    try {
      const res = runHook(HOOK, {
        payload: { agent_type: 'dhpk:architect', agent_id: 'i9', last_assistant_message: msg },
        projectDir: repo,
      });
      assertInterruptAdvisory(res, kind, 'dhpk:architect', 'i9');
      const [rec] = readLog(repo);
      assert.strictEqual(rec.interrupted, true);
      assert.strictEqual(rec.interrupt_kind, kind);
    } finally {
      rmRepo(repo);
    }
  });
}

test('interrupt advisory: synthetic last transcript entry logs interrupted and the previous real model', () => {
  const repo = mkRepo();
  try {
    const synthetic = JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit · resets 12pm (Asia/Taipei)" }] },
    });
    const transcript = writeTranscript(repo, [assistant('claude-sonnet-5-5'), synthetic]);
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:architect', agent_id: 's1', agent_transcript_path: transcript },
      projectDir: repo,
    });
    assertInterruptAdvisory(res, 'rate_limit_weekly', 'dhpk:architect', 's1');
    const [rec] = readLog(repo);
    assert.strictEqual(rec.interrupted, true);
    assert.strictEqual(rec.interrupt_kind, 'rate_limit_weekly');
    assert.strictEqual(rec.model, 'claude-sonnet-5-5');
  } finally {
    rmRepo(repo);
  }
});

test('interrupt advisory: synthetic entry with unrecognized text is logged as synthetic_other without advisory', () => {
  const repo = mkRepo();
  try {
    const synthetic = JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } });
    const transcript = writeTranscript(repo, [synthetic]);
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:architect', agent_id: 's2', agent_transcript_path: transcript, last_assistant_message: 'No response requested.' },
      projectDir: repo,
    });
    assert.strictEqual(res.status, 0);
    assert.strictEqual(res.stdout.trim(), '', `expected no advisory, got: ${res.stdout}`);
    const [rec] = readLog(repo);
    assert.strictEqual(rec.interrupted, false);
    assert.strictEqual(rec.interrupt_kind, 'synthetic_other');
    assert.strictEqual(rec.model, null);
  } finally {
    rmRepo(repo);
  }
});

test('interrupt advisory: a synthetic entry followed by a real assistant entry is not flagged', () => {
  const repo = mkRepo();
  try {
    const synthetic = JSON.stringify({
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 4pm" }] },
    });
    const transcript = writeTranscript(repo, [synthetic, assistant('claude-sonnet-5-5')]);
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:architect', agent_id: 's3', agent_transcript_path: transcript },
      projectDir: repo,
    });
    assert.strictEqual(res.stdout.trim(), '', `expected no advisory, got: ${res.stdout}`);
    const [rec] = readLog(repo);
    assert.strictEqual(rec.interrupted, false);
    assert.strictEqual(rec.interrupt_kind, null);
    assert.strictEqual(rec.model, 'claude-sonnet-5-5');
  } finally {
    rmRepo(repo);
  }
});

test('interrupt advisory: a long normal report quoting the limit text mid-text is not flagged', () => {
  const repo = mkRepo();
  try {
    const long = 'Done. Findings: ' + 'x'.repeat(500) + " the user saw \"You've hit your limit\" earlier.";
    const mid = "Summary: the log shows You've hit your 5-hour limit once.";
    for (const msg of [long, mid, "You've hit your limit " + 'y'.repeat(450)]) {
      const res = runHook(HOOK, {
        payload: { agent_type: 'dhpk:architect', agent_id: 'n9', last_assistant_message: msg },
        projectDir: repo,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout, '');
    }
    for (const rec of readLog(repo)) {
      assert.strictEqual(rec.interrupted, false);
      assert.strictEqual(rec.interrupt_kind, null);
    }
  } finally {
    rmRepo(repo);
  }
});

test('interrupt advisory: without jq stays silent with exit 0', () => {
  const repo = mkRepo();
  const bin = mkNoJqBin();
  try {
    const res = runHook(HOOK, {
      payload: { agent_type: 'dhpk:architect', agent_id: 'j1', last_assistant_message: "You've hit your 5-hour limit" },
      projectDir: repo,
      env: { PATH: bin },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '');
  } finally {
    rmRepo(repo);
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

// --- stop advisory dispatch config once ---

// stop-advisory-dispatch.sh parses the project config once in the parent; the
// three advisory blocks inherit the overlay instead of each forking python3
// through load-project-config.sh. Also checks that the overlay still reaches
// the blocks (profile set only in settings.json).

const CONFIG_ONCE_HOOK = 'stop-advisory-dispatch.sh';

function writeSettings(repo, options) {
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.claude', 'settings.json'),
    JSON.stringify({ pluginConfigs: { 'dhpk@dhpk': { options } } })
  );
}

// A python3 shim that counts invocations, then runs the real interpreter.
function mkPythonCounter() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-pycount-'));
  const log = path.join(dir, 'calls.log');
  const real = execFileSync('bash', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'python3'), `#!/bin/sh\necho x >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  return { dir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0) };
}

const noProfileEnv = { profile: null, deleteEnv: ['CLAUDE_PLUGIN_OPTION_HOOK_PROFILE', 'DHPK_HOOK_PROFILE'] };

test('project config is parsed by exactly one python3 call per Stop dispatch', () => {
  const repo = mkRepo();
  const py = mkPythonCounter();
  try {
    writeSettings(repo, { modules: 'js', hook_profile: 'standard' });
    const res = runHook(CONFIG_ONCE_HOOK, {
      payload: { session_id: 's1' },
      projectDir: repo,
      ...noProfileEnv,
      env: { PATH: `${py.dir}${path.delimiter}${process.env.PATH}` },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(py.calls(), 1);
  } finally {
    rmRepo(repo);
    fs.rmSync(py.dir, { recursive: true, force: true });
  }
});

test('settings.json profile=standard still surfaces module findings and clears the file', () => {
  const repo = mkRepo();
  try {
    writeSettings(repo, { hook_profile: 'standard' });
    const sess = sessionsDir(repo);
    fs.mkdirSync(sess, { recursive: true });
    fs.writeFileSync(path.join(sess, '.module-findings'), 'finding-from-lint\n');
    const res = runHook(CONFIG_ONCE_HOOK, { payload: {}, projectDir: repo, ...noProfileEnv });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('finding-from-lint'), res.stdout);
    assert.ok(!fs.existsSync(path.join(sess, '.module-findings')));
  } finally {
    rmRepo(repo);
  }
});

test('settings.json hook_profile=minimal suppresses the surfaced findings but clears the file', () => {
  const repo = mkRepo();
  try {
    writeSettings(repo, { hook_profile: 'minimal' });
    const sess = sessionsDir(repo);
    fs.mkdirSync(sess, { recursive: true });
    fs.writeFileSync(path.join(sess, '.module-findings'), 'finding-from-lint\n');
    const res = runHook(CONFIG_ONCE_HOOK, { payload: {}, projectDir: repo, ...noProfileEnv });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '');
    assert.ok(!fs.existsSync(path.join(sess, '.module-findings')));
  } finally {
    rmRepo(repo);
  }
});

// --- post edit advisory ---

// Coverage for post-edit-advisory.sh (PostToolUse Edit|Write|MultiEdit, async):
//   - CRLF normalization: a .sh file containing \r\n line endings gets its \r
//     stripped in place, with a plain stdout echo (not systemMessage JSON).
//   - Root-manifest lockfile-sync reminder: editing a ROOT-LEVEL package
//     manifest (e.g. package.json) emits a systemMessage naming the lock file.
//   - Negative: a nested manifest (contains a slash) does NOT trigger the
//     lockfile reminder.
//   - Always exits 0.

const EDIT_ADVISORY_HOOK = 'post-edit-advisory.sh';

function mkRepoEditAdvisory() {
  return mkRepoRaw({ prefix: 'dhpk-pea-' });
}

function runHookEditAdvisory(repo, filePath) {
  return runHookRaw(EDIT_ADVISORY_HOOK, {
    payload: { tool_input: { file_path: filePath } },
    cwd: repo,
  });
}

test('CRLF line endings in a .sh file are normalised to LF', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const shFile = path.join(repo, 'script.sh');
    fs.writeFileSync(shFile, '#!/usr/bin/env bash\r\necho hi\r\n');
    const res = runHookEditAdvisory(repo, shFile);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(res.stdout.includes('[crlf-fix] normalised line endings'),
      `expected crlf-fix message, got: ${res.stdout}`);
    const content = fs.readFileSync(shFile, 'utf8');
    assert.ok(!content.includes('\r'), 'expected \\r stripped from file');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a .sh file with no CRLF is left untouched (no crlf-fix message)', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const shFile = path.join(repo, 'clean.sh');
    fs.writeFileSync(shFile, '#!/usr/bin/env bash\necho hi\n');
    const res = runHookEditAdvisory(repo, shFile);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(!res.stdout.includes('crlf-fix'), `expected no crlf-fix message, got: ${res.stdout}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('editing root-level package.json emits lockfile-sync systemMessage', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const manifest = path.join(repo, 'package.json');
    fs.writeFileSync(manifest, '{}');
    const res = runHookEditAdvisory(repo, manifest);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(res.stdout.includes('"systemMessage"'), `expected systemMessage JSON, got: ${res.stdout}`);
    assert.ok(res.stdout.includes('package-lock.json'),
      `expected package-lock.json mention, got: ${res.stdout}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('editing a NESTED package.json (contains slash) does not trigger lockfile reminder', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const nestedDir = path.join(repo, 'vendor', 'lib');
    fs.mkdirSync(nestedDir, { recursive: true });
    const manifest = path.join(nestedDir, 'package.json');
    fs.writeFileSync(manifest, '{}');
    const res = runHookEditAdvisory(repo, manifest);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(!res.stdout.includes('systemMessage'), `expected no reminder, got: ${res.stdout}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('editing composer.json at root names composer.lock', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const manifest = path.join(repo, 'composer.json');
    fs.writeFileSync(manifest, '{}');
    const res = runHookEditAdvisory(repo, manifest);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(res.stdout.includes('composer.lock'), `expected composer.lock mention, got: ${res.stdout}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function pythonProbe(repo) {
  fs.writeFileSync(path.join(repo, 'python3'), '#!/bin/sh\necho hit >> "$LOG"\nexit 1\n', { mode: 0o755 });
  return { PATH: repo + path.delimiter + process.env.PATH, LOG: path.join(repo, 'calls') };
}

test('successful empty jq results skip Python and parser failures tolerate strict mode', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const probe = pythonProbe(repo);
    const extract = (payload, searchPath = probe.PATH) => {
      const result = spawnSync('bash', ['-c', [
        'set -euo pipefail', '. "$1"', 'PATH="$2"',
        'extract_tool_input value "$3"', 'extract_top_field value "$3"', 'printf done',
      ].join('\n'), 'test', path.resolve(__dirname, '../scripts/hooks/_lib/payload.sh'), searchPath, payload],
      { encoding: 'utf8', env: { ...process.env, ...probe } });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, 'done');
    };
    extract('{');
    extract('{}', repo);
    assert.strictEqual(fs.readFileSync(probe.LOG, 'utf8'), 'hit\n'.repeat(4));
    for (const value of [undefined, null, false]) {
      extract(JSON.stringify({ value, tool_input: { value } }));
    }
    assert.strictEqual(fs.readFileSync(probe.LOG, 'utf8'), 'hit\n'.repeat(4));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('ordinary edits skip Python even with local project settings', () => {
  const repo = mkRepoEditAdvisory();
  try {
    const env = pythonProbe(repo);
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude/settings.local.json'), '{}');
    const res = runHookRaw(EDIT_ADVISORY_HOOK, {
      cwd: repo, env, payload: { tool_input: { file_path: path.join(repo, 'app.js') } },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!fs.existsSync(env.LOG));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// --- parallel dispatch scope ---

// Exercise git's path-scoped status/diff behavior in a throwaway repository.
// The repository has no executable worker dispatcher or shared-state
// reconciler; the related prompt and policy contracts are covered by
// parallel-dispatch-contract.test.js and opsx-orchestration-decision-policy.test.js.

function git(repo, args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

function writeFile(repo, rel, content) {
  const fp = path.join(repo, rel);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content);
}

// This repo has no executable worker/orchestrator implementation to drive.
// Preserve the concrete git pathspec contract and avoid asserting hand-written
// state as evidence of orchestration behavior.
test('a path-scoped git diff excludes sibling edits and leaves sibling content intact', () => {
  const repo = mkRepo({ gitConfig: true });
  try {
    writeFile(repo, 'a.txt', 'a\n');
    writeFile(repo, 'b.txt', 'b\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'seed']);

    // The assigned worker changes a.txt while a sibling changes b.txt in the
    // same checkout; the actual git pathspec is the observable contract.
    writeFile(repo, 'a.txt', 'a-edited\n');
    writeFile(repo, 'b.txt', 'b-edited\n');

    const unscoped = git(repo, ['status', '--porcelain']);
    assert.ok(unscoped.includes('a.txt') && unscoped.includes('b.txt'),
      'sanity check: the unfiltered working tree shows both workers\' edits');

    const workerAScoped = git(repo, ['status', '--porcelain', '--', 'a.txt']);
    assert.ok(workerAScoped.includes('a.txt'), 'worker A\'s scoped status must show its own assigned file');
    assert.ok(!workerAScoped.includes('b.txt'),
      'worker A\'s scoped status must NOT show the sibling\'s out-of-scope edit');

    const workerADiffNames = git(repo, ['diff', '--name-only', '--', 'a.txt']).trim().split('\n').filter(Boolean);
    assert.deepStrictEqual(workerADiffNames, ['a.txt'],
      'worker A\'s path-scoped diff --name-only must list assigned files only');
    assert.strictEqual(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b-edited\n',
      'reading the assigned diff must leave the sibling edit intact');
  } finally {
    rmRepo(repo);
  }
});

run('subagent-stop-verify');
