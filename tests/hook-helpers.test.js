'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const { SECRET_PATTERNS, containsSecret } = require('../scripts/lib/secret-patterns');
const agentsSkills = require('../scripts/lib/agents-skills-package');
const { redactSensitiveText, redactedErrorText } = require('../scripts/lib/redaction');

// --- json out ---

// Coverage for scripts/hooks/_lib/json-out.sh: json_escape, emit_system_message,
// emit_additional_context.

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'scripts', 'hooks', '_lib', 'json-out.sh');

function sh(cmd) {
  return spawnSync('bash', ['-c', `source "${LIB}"; ${cmd}`], { encoding: 'utf8', timeout: 10000 });
}

test('json_escape wraps a plain string in quotes', () => {
  const res = sh('json_escape "hello"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), '"hello"');
});

test('json_escape correctly escapes quotes and newlines', () => {
  const res = sh('json_escape $\'line1"\\nline2\'');
  assert.strictEqual(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim());
  assert.strictEqual(parsed, 'line1"\nline2');
});

test('emit_system_message prints valid JSON with systemMessage key', () => {
  const res = sh('emit_system_message "hello world"');
  assert.strictEqual(res.status, 0, res.stderr);
  const obj = JSON.parse(res.stdout.trim());
  assert.strictEqual(obj.systemMessage, 'hello world');
});

test('emit_system_message is a no-op on empty text', () => {
  const res = sh('emit_system_message ""; echo "EXIT:$?"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:0');
});

test('emit_additional_context prints hookSpecificOutput with event name and context', () => {
  const res = sh('emit_additional_context "PreToolUse" "some context"');
  assert.strictEqual(res.status, 0, res.stderr);
  const obj = JSON.parse(res.stdout.trim());
  assert.strictEqual(obj.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.strictEqual(obj.hookSpecificOutput.additionalContext, 'some context');
});

test('emit_additional_context is a no-op on empty context (edge case)', () => {
  const res = sh('emit_additional_context "PreToolUse" ""; echo "OUT:[$?]"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'OUT:[0]');
});

test('json_escape emits valid JSON through the manual fallback without python3 or jq', () => {
  const input = 'quote " slash \\\nline';
  const res = spawnSync('/bin/bash', ['-c', 'source "$DHPK_JSON_OUT_LIB"; json_escape "$DHPK_JSON_OUT_INPUT"'], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      PATH: '/dhpk-test-path-without-python-or-jq',
      DHPK_JSON_OUT_LIB: LIB,
      DHPK_JSON_OUT_INPUT: input,
    },
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(JSON.parse(res.stdout.trim()), input);
});

// --- learning db ---

// Coverage for scripts/hooks/_lib/learning-db.sh: ldb_enabled, ldb_path,
// ldb_record, ldb_aggregate, ldb_top, ldb_graduation_candidates, and the
// size-based rotation in ldb_rotate_if_needed.

const LEARNING_DB_LIB = path.join(ROOT, 'scripts', 'hooks', '_lib', 'learning-db.sh');

const jqCheck = spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf8' });
const hasJq = jqCheck.status === 0;

function tmpProject() {
  return makeTempDir('dhpk-ldb-');
}

function shLearningDb(root, cmd, extraEnv) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, ...(extraEnv || {}) };
  delete env.DHPK_LEARNING_DB;
  Object.assign(env, extraEnv || {});
  return spawnSync('bash', ['-c', `source "${LEARNING_DB_LIB}"; ${cmd}`], { encoding: 'utf8', timeout: 10000, env });
}

test('ldb_enabled is false by default (no env, no plugin option)', () => {
  const res = shLearningDb(tmpProject(), 'ldb_enabled; echo "EXIT:$?"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:1');
});

test('DHPK_LEARNING_DB=1 force-enables regardless of plugin option', () => {
  const res = shLearningDb(tmpProject(), 'ldb_enabled; echo "EXIT:$?"', { DHPK_LEARNING_DB: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:0');
});

test('DHPK_LEARNING_DB=0 force-disables even if plugin option is true', () => {
  const res = shLearningDb(tmpProject(), 'ldb_enabled; echo "EXIT:$?"', {
    DHPK_LEARNING_DB: '0',
    CLAUDE_PLUGIN_OPTION_LEARNING_DB_ENABLED: 'true',
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:1');
});

test('ldb_path echoes .claude/artifacts/learning.jsonl under CLAUDE_PROJECT_DIR', () => {
  const root = tmpProject();
  const res = shLearningDb(root, 'ldb_path');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), path.join(root, '.claude/artifacts/learning.jsonl'));
});

test('ldb_record is a no-op when the learning DB is disabled (no file created)', () => {
  const root = tmpProject();
  const res = shLearningDb(root, 'ldb_record success "sig:test" "detail" ; echo "EXIT:$?"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:0');
  assert.ok(!fs.existsSync(path.join(root, '.claude/artifacts/learning.jsonl')));
});

test('ldb_record appends a JSON line with expected fields when enabled', () => {
  const root = tmpProject();
  const res = shLearningDb(root, 'ldb_record success "sig:test" "detail-text"', { DHPK_LEARNING_DB: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  const file = path.join(root, '.claude/artifacts/learning.jsonl');
  assert.ok(fs.existsSync(file), 'learning.jsonl not created');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.strictEqual(rec.kind, 'success');
  assert.strictEqual(rec.sig, 'sig:test');
  assert.strictEqual(rec.detail, 'detail-text');
  assert.strictEqual(rec.weight, 0.05);
});

test('ldb_record defaults failure weight to -0.1', () => {
  const root = tmpProject();
  shLearningDb(root, 'ldb_record failure "sig:fail"', { DHPK_LEARNING_DB: '1' });
  const file = path.join(root, '.claude/artifacts/learning.jsonl');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.strictEqual(rec.weight, -0.1);
});

test('ldb_record no-ops when kind or sig missing (edge case)', () => {
  const root = tmpProject();
  const res = shLearningDb(root, 'ldb_record "" "sig" ; echo "EXIT:$?"', { DHPK_LEARNING_DB: '1' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'EXIT:0');
  assert.ok(!fs.existsSync(path.join(root, '.claude/artifacts/learning.jsonl')));
});

if (hasJq) {
  test('ldb_aggregate + ldb_top surface a high-confidence signature after repeated successes', () => {
    const root = tmpProject();
    let cmd = '';
    for (let i = 0; i < 3; i += 1) {
      cmd += `ldb_record success "sig:stable" "obs${i}"; `;
    }
    cmd += 'ldb_top 5 2';
    const res = shLearningDb(root, cmd, { DHPK_LEARNING_DB: '1' });
    assert.strictEqual(res.status, 0, res.stderr);
    const line = res.stdout.trim();
    assert.ok(line.includes('sig:stable'), `expected sig in top output: ${line}`);
    const cols = line.split('\t');
    assert.strictEqual(cols[1], '3', `expected obs=3, got: ${line}`);
  });

  test('ldb_graduation_candidates excludes signatures below the confidence/obs threshold', () => {
    const root = tmpProject();
    const res = shLearningDb(root, 'ldb_record success "sig:once"; ldb_graduation_candidates', { DHPK_LEARNING_DB: '1' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), '', `expected no graduation candidates yet: ${res.stdout}`);
  });
} else {
  test('jq unavailable: ldb_aggregate no-ops without error (edge case)', () => {
    const root = tmpProject();
    const res = shLearningDb(root, 'ldb_record success "sig:x"; ldb_aggregate; echo "EXIT:$?"', { DHPK_LEARNING_DB: '1' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.trim().endsWith('EXIT:0'));
  });
}

test('ldb_rotate_if_needed archives the log once it exceeds the byte cap', () => {
  const root = tmpProject();
  const file = path.join(root, '.claude/artifacts/learning.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x'.repeat(200));
  const res = shLearningDb(root, `ldb_rotate_if_needed "${file}"`, { DHPK_LEARNING_CAP_BYTES: '100' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(!fs.existsSync(file), 'original file should have been moved');
  const archiveDir = path.join(root, '.claude/artifacts/learning-archive');
  assert.ok(fs.existsSync(archiveDir), 'archive dir not created');
  const archived = fs.readdirSync(archiveDir);
  assert.strictEqual(archived.length, 1, `expected 1 archived file, got: ${archived.join(',')}`);
  assert.strictEqual(fs.readFileSync(path.join(archiveDir, archived[0]), 'utf8'), 'x'.repeat(200));
});

test('ldb_rotate_if_needed is a no-op when file is under the cap (edge case)', () => {
  const root = tmpProject();
  const file = path.join(root, '.claude/artifacts/learning.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'small');
  const res = shLearningDb(root, `ldb_rotate_if_needed "${file}"`, { DHPK_LEARNING_CAP_BYTES: '52428800' });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(file), 'file should remain in place');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'small');
});

// --- runtime config csv ---

// Characterization of dhpk_config_csv (runtime-config.sh) and active_modules_list
// (modules.sh) trimming. Expected values were captured from the awk/xargs
// implementation, so the pure-bash replacement must reproduce them exactly:
// quotes, whitespace runs, empty fields, glob characters and leading dashes.

const LIB_DIR = path.join(__dirname, '..', 'scripts', 'hooks', '_lib');

// Runs `body` in a scratch cwd that holds files named x and y, so an unguarded
// glob would expand `*` / `?` into file names.
function shConfigCsv(body, env) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-csv-'));
  fs.writeFileSync(path.join(cwd, 'x'), '');
  fs.writeFileSync(path.join(cwd, 'y'), '');
  try {
    const clean = { ...process.env };
    delete clean.DHPK_ACTIVE_MODULES;
    delete clean.CLAUDE_PLUGIN_OPTION_MODULES;
    return spawnSync('bash', ['-c', `source "${LIB_DIR}/modules.sh"; ${body}`], {
      cwd, encoding: 'utf8', timeout: 10000, env: Object.assign(clean, env),
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const csv = (raw) => shConfigCsv("dhpk_config_csv modules ''", { CLAUDE_PLUGIN_OPTION_MODULES: raw });
const mods = (raw) => {
  const res = shConfigCsv('active_modules_list', { DHPK_ACTIVE_MODULES: raw });
  return { list: res.stdout.split('\n').filter(Boolean), res };
};

const CSV_CASES = [
  [' a , b ', 'a,b'],
  ['a,,b,', 'a,b'],
  [',,,', ''],
  ['   ', ''],
  ['a  b ,\tc', 'a b,c'],
  ['\ta\t', 'a'],
  ['*,?', '*,?'],
  ['a "b" c', 'a "b" c'],
  ["it's, x", "it's,x"],
  ["'php',\"react\"", "'php',\"react\""],
  ['a,b\nc,d', 'a,b'],
  ['-n,-e,ok', '-n,-e,ok'],
];

for (const [raw, expected] of CSV_CASES) {
  test(`dhpk_config_csv ${JSON.stringify(raw)} -> ${JSON.stringify(expected)}`, () => {
    const res = csv(raw);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, expected);
  });
}

test('dhpk_config_csv leaves glob state of the caller untouched', () => {
  const res = shConfigCsv("dhpk_config_csv modules '' >/dev/null; echo \"flags=$-\"; echo *", { CLAUDE_PLUGIN_OPTION_MODULES: ' a , b ' });
  assert.ok(!/flags=.*f/.test(res.stdout), res.stdout);
  assert.ok(/x y/.test(res.stdout), 'caller globbing must still work');
});

test('dhpk_config_csv keeps the caller IFS', () => {
  const res = shConfigCsv("IFS=:; dhpk_config_csv modules '' >/dev/null; printf '%s' \"$IFS\"", { CLAUDE_PLUGIN_OPTION_MODULES: 'a, b' });
  assert.strictEqual(res.stdout, ':');
});

const MODULE_CASES = [
  [' a , b ', ['a', 'b']],
  ['a,,b,', ['a', 'b']],
  ['a  b ,\tc', ['a b', 'c']],
  ['*,?', ['*', '?']],
  ['a "b" c', ['a b c']],
  ["'php',\"react\"", ['php', 'react']],
  ['"a b"', ['a b']],
  ['-n,-e,-x,ok', ['-x', 'ok']],
  ['php,php, php', ['php']],
  [' -n,  -E x', ['x']],
  ['a -n', ['a -n']],
  ['\ra\r\tb, \rc ', ['a\r b', 'c']],
  ['a\\b', ['ab']],
];

for (const [raw, expected] of MODULE_CASES) {
  test(`active_modules_list ${JSON.stringify(raw)} -> ${JSON.stringify(expected)}`, () => {
    const { list, res } = mods(raw);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.deepStrictEqual(list, expected);
  });
}

test("active_modules_list drops an item with an unmatched quote (xargs rejects it)", () => {
  const { list } = mods("it's, x");
  assert.deepStrictEqual(list, ['x']);
});

// --- secret patterns ---

// One secret-pattern list for canonical skill content (#1248). The agents-skills
// generator and the project projection publisher used to miss URL-embedded
// credentials that the AGY generator blocked.

const SECRETS = [
  'token ghp_abcdefghijklmnopqrstuvwxyz0123',
  'key sk-abcdefghijklmnopqrstuvwxyz',
  'password: abcdefghijklmnop1234',
  'postgres://user:pass@db.example/app',
  'https://user:pass@example.com/repo',
  'mongodb+srv://u:p@cluster/db',
];
const CLEAN = [
  'postgres://db.example/app',
  'https://example.com/user@domain',
  'password: ${SECRET_FROM_ENV}',
  'see sk-short',
];

// Synthetic, format-valid but fake values assembled at runtime.
const AWS_KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const SLACK_TOKEN = ['xoxb', 'abcdefghijklmnopqrstuvwx'].join('-');
const PRIVATE_KEY = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
const GITHUB_PAT = ['github_pat', 'abcdefghijklmnopqrstuvwxyz0123'].join('_');

test('the shared list detects every known secret form and passes clean text', () => {
  assert.strictEqual(SECRET_PATTERNS.length, 7);
  for (const text of [...SECRETS, `aws ${AWS_KEY}`, `slack ${SLACK_TOKEN}`, PRIVATE_KEY, GITHUB_PAT]) {
    assert.strictEqual(containsSecret(text), true, text);
  }
  for (const text of [...CLEAN, 'AKIA-not-a-key', 'xoxb-short', '-----BEGIN PUBLIC KEY-----']) {
    assert.strictEqual(containsSecret(text), false, text);
  }
});

test('the Agent MCP scan extends the shared base with its own rules (#1252)', () => {
  const { MCP_SECRET_PATTERNS } = require('../scripts/lib/agent-plugin-package');
  for (const [label, list] of [['agent mcp', MCP_SECRET_PATTERNS]]) {
    const rules = list.map((pattern) => `/${pattern.source}/${pattern.flags}`);
    for (const shared of SECRET_PATTERNS) {
      const rule = `/${shared.source}/${shared.flags}`;
      assert.ok(rules.includes(rule), `${label} must include shared rule ${rule} with the same flags`);
    }
    assert.ok(list.length > SECRET_PATTERNS.length, `${label} keeps its MCP-specific rules`);
    // Formats the MCP lists used to miss before sharing the base.
    for (const text of [GITHUB_PAT, AWS_KEY, 'mariadb://user:pass@db.example/app']) {
      assert.ok(list.some((pattern) => pattern.test(text)), `${label} must catch ${text.slice(0, 12)}…`);
    }
  }
  assert.ok(MCP_SECRET_PATTERNS.some((pattern) => pattern.test('Authorization: Basic abcdefgh12')), 'agent keeps bearer/basic');
});

test('the agents-skills generator uses the shared list, including URL credentials', () => {
  assert.strictEqual(agentsSkills.containsSecret('postgres://user:pass@db.example/app'), true);
  for (const text of CLEAN) assert.strictEqual(agentsSkills.containsSecret(text), false, text);
});

// --- redaction ---

test('redacts authorization schemes, assignments, and connection strings', () => {
  const marker = 'REDACTION_MARKER_SHOULD_NOT_LEAK_123456789';
  const output = redactSensitiveText([
    `Authorization: Bearer ${marker}`,
    `proxy-authorization: Basic ${marker}`,
    `token="${marker}"`,
    `postgres://user:${marker}@db.example.test/app`,
  ].join('\n'));
  assert.doesNotMatch(output, new RegExp(marker));
  assert.match(output, /Authorization:\s*<redacted>/i);
  assert.match(output, /<redacted>@db\.example\.test/);
});

test('redacts before truncating the retained diagnostic tail', () => {
  const marker = 'TAIL_SECRET_MARKER_SHOULD_NOT_LEAK_123456789';
  const output = redactSensitiveText(`${'x'.repeat(900)} token=${marker}`, { maxLength: 80 });
  assert.doesNotMatch(output, new RegExp(marker));
  assert.match(output, /token:\s*<redacted>/i);
  assert.ok(output.length <= 80);
});

test('redacts JSON-shaped quoted secret keys', () => {
  const marker = 'JSON_SECRET_MARKER_SHOULD_NOT_LEAK_123456789';
  const output = redactSensitiveText(`{"api_key":"${marker}","token":"${marker}","password":"${marker}"}`);
  assert.doesNotMatch(output, new RegExp(marker));
  assert.doesNotMatch(output, /JSON_SECRET_MARKER/);
});

test('redacts Cursor session token field names', () => {
  const marker = 'CURSOR_SESSION_SECRET_MARKER_SHOULD_NOT_LEAK_123456789';
  const output = redactSensitiveText(JSON.stringify({
    accessToken: marker,
    refreshToken: marker,
    oauthToken: marker,
    token: marker,
  }));
  assert.doesNotMatch(output, new RegExp(marker));
  assert.match(output, /accessToken:\s*<redacted>/i);
  assert.match(output, /refreshToken:\s*<redacted>/i);
  assert.match(output, /oauthToken:\s*<redacted>/i);
});

test('redactedErrorText redacts then truncates an Error message to 800 characters', () => {
  const marker = 'ERROR_SECRET_MARKER_SHOULD_NOT_LEAK_123456789';
  const output = redactedErrorText(new Error(`${'y'.repeat(900)} token=${marker}`));
  assert.doesNotMatch(output, new RegExp(marker));
  assert.match(output, /token:\s*<redacted>/i);
  assert.ok(output.length <= 800);
  assert.strictEqual(redactedErrorText(new Error('boom'), { maxLength: 3 }), 'oom');
});

test('redactedErrorText falls back to the fallback text or the value itself without a message', () => {
  assert.strictEqual(redactedErrorText(new Error(''), { fallback: 'unknown setup error' }), 'unknown setup error');
  assert.strictEqual(redactedErrorText(null, { fallback: 'unknown setup error' }), 'unknown setup error');
  assert.strictEqual(redactedErrorText('plain string failure'), 'plain string failure');
  assert.strictEqual(redactedErrorText({ code: 'E' }), '[object Object]');
});

// --- post obs ---

// Coverage for skills/opsx-apply-resume/scripts/post-obs.sh.
// Every HTTP call is served by a local curl stub; this suite never uses a network.

const SCRIPT = path.join(ROOT, 'skills', 'opsx-apply-resume', 'scripts', 'post-obs.sh');

function makeWorkspace(payloadText = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-obs-'));
  const bin = path.join(dir, 'bin');
  const tmpDir = path.join(dir, 'tmp');
  const payloadFile = path.join(dir, 'payload.json');
  const curlLog = path.join(dir, 'curl-requests.jsonl');
  const captureFile = path.join(dir, 'posted-payload.bin');
  const resultPathFile = path.join(dir, 'result-path.txt');
  fs.mkdirSync(bin);
  fs.mkdirSync(tmpDir);
  if (payloadText) fs.writeFileSync(payloadFile, payloadText);

  const fakeCurl = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'fs.appendFileSync(process.env.CURL_LOG_FILE, JSON.stringify(args) + "\\n");',
    'const url = args.find((value) => value.startsWith("http://")) || "";',
    'if (url.endsWith("/health")) {',
    '  if (process.env.CURL_HEALTH_MODE === "up") process.stdout.write("{\\"ok\\":true}");',
    '  process.exit(process.env.CURL_HEALTH_MODE === "up" ? 0 : 7);',
    '}',
    'const dataIndex = args.indexOf("-d");',
    'const outputIndex = args.indexOf("-o");',
    'const dataArg = dataIndex >= 0 ? args[dataIndex + 1] : "";',
    'const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : "";',
    'if (!dataArg.startsWith("@") || !outputPath) process.exit(94);',
    'fs.copyFileSync(dataArg.slice(1), process.env.CURL_CAPTURE_FILE);',
    'fs.writeFileSync(process.env.CURL_RESULT_PATH_FILE, outputPath);',
    'fs.writeFileSync(outputPath, "{\\"id\\":7351}");',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'curl'), fakeCurl, { mode: 0o755 });
  fs.chmodSync(path.join(bin, 'curl'), 0o755);

  return { dir, bin, tmpDir, payloadFile, curlLog, captureFile, resultPathFile };
}

function runScript(workspace, args, healthMode = 'up') {
  return spawnSync('/bin/bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      PATH: workspace.bin + path.delimiter + process.env.PATH,
      TMPDIR: workspace.tmpDir,
      CLAUDE_MEM_WORKER_PORT: '37777',
      CURL_HEALTH_MODE: healthMode,
      CURL_LOG_FILE: workspace.curlLog,
      CURL_CAPTURE_FILE: workspace.captureFile,
      CURL_RESULT_PATH_FILE: workspace.resultPathFile,
    },
  });
}

function readRequests(workspace) {
  if (!fs.existsSync(workspace.curlLog)) return [];
  return fs.readFileSync(workspace.curlLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

test('successful worker health check posts exact payload bytes and deduplicates the same observation', () => {
  const payloadText = '{\n  "title": "Résumé \\"quoted\\"",\n  "content": "first line\\nsecond line $HOME & {curly}",\n  "concepts": ["dedup-test", "secondary"]\n}\n';
  const workspace = makeWorkspace(payloadText);
  try {
    const first = runScript(workspace, [workspace.payloadFile]);
    assert.strictEqual(first.status, 0, first.stderr);
    assert.strictEqual(first.stdout.trim(), '7351');
    const firstRequests = readRequests(workspace);
    assert.strictEqual(firstRequests.length, 2, 'one health check and one observation POST are expected');
    assert.ok(firstRequests[0].includes('http://127.0.0.1:37777/health'));
    assert.ok(firstRequests[1].includes('-X'));
    assert.strictEqual(firstRequests[1][firstRequests[1].indexOf('-X') + 1], 'POST');
    assert.ok(firstRequests[1].includes('http://127.0.0.1:37777/api/observations'));
    const dataIndex = firstRequests[1].indexOf('-d');
    assert.ok(dataIndex >= 0, 'POST must use curl -d @file');
    assert.strictEqual(firstRequests[1][dataIndex + 1], '@' + workspace.payloadFile);
    assert.deepStrictEqual(fs.readFileSync(workspace.captureFile), Buffer.from(payloadText));

    const outputIndex = firstRequests[1].indexOf('-o');
    const resultPath = firstRequests[1][outputIndex + 1];
    assert.ok(resultPath.startsWith(workspace.tmpDir + path.sep + 'claude-mem-obs-result.'));
    assert.strictEqual(fs.readFileSync(workspace.resultPathFile, 'utf8'), resultPath);
    assert.ok(!fs.existsSync(resultPath), 'the response temp file must be removed after parsing');
    const cacheDirectories = fs.readdirSync(workspace.tmpDir)
      .filter((name) => name.startsWith('claude-mem-obs-cache-'));
    assert.strictEqual(cacheDirectories.length, 1, 'dedup must use one private cache directory');
    const cacheDirectory = path.join(workspace.tmpDir, cacheDirectories[0]);
    const cacheStat = fs.lstatSync(cacheDirectory);
    assert.ok(cacheStat.isDirectory() && !cacheStat.isSymbolicLink());
    assert.strictEqual(cacheStat.mode & 0o777, 0o700, 'cache directory must be private');
    assert.strictEqual(cacheStat.uid, process.geteuid(), 'cache directory must belong to this user');
    const cacheFiles = fs.readdirSync(cacheDirectory);
    assert.strictEqual(cacheFiles.length, 1, 'the fingerprint must be stored in the private cache');
    const cacheFileStat = fs.lstatSync(path.join(cacheDirectory, cacheFiles[0]));
    assert.ok(cacheFileStat.isFile() && !cacheFileStat.isSymbolicLink());
    assert.strictEqual(cacheFileStat.mode & 0o777, 0o600, 'cache entry must be private');
    assert.strictEqual(cacheFileStat.uid, process.geteuid());
    assert.strictEqual(cacheFileStat.nlink, 1, 'cache entry must not be hard-linked');

    const second = runScript(workspace, [workspace.payloadFile]);
    assert.strictEqual(second.status, 0, second.stderr);
    assert.strictEqual(second.stdout.trim(), '7351');
    assert.match(second.stderr, /dedup: identical to last observation/);
    const allRequests = readRequests(workspace);
    assert.strictEqual(allRequests.length, 3, 'the duplicate must make a health check but no second POST');
    assert.ok(allRequests[2].includes('http://127.0.0.1:37777/health'));
  } finally {
    fs.rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test('unavailable worker returns null without attempting an observation POST', () => {
  const workspace = makeWorkspace('{"title":"offline","content":"no post","concepts":["offline"]}\n');
  try {
    const res = runScript(workspace, [workspace.payloadFile], 'down');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), 'null');
    const requests = readRequests(workspace);
    assert.strictEqual(requests.length, 1);
    assert.ok(requests[0].includes('http://127.0.0.1:37777/health'));
  } finally {
    fs.rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test('missing payload argument and missing payload file fail before calling curl', () => {
  const workspace = makeWorkspace();
  try {
    const noArgument = runScript(workspace, []);
    assert.strictEqual(noArgument.status, 1);
    assert.ok(noArgument.stdout.includes('ERROR: payload file argument required'));

    const missingFile = runScript(workspace, [path.join(workspace.dir, 'absent.json')]);
    assert.strictEqual(missingFile.status, 1);
    assert.ok(missingFile.stdout.includes('ERROR: payload file not found'));
    assert.deepStrictEqual(readRequests(workspace), []);
  } finally {
    fs.rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test('result temp-file templates retain the TMPDIR and BSD mktemp contract', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const templates = [...source.matchAll(/mktemp\s+(?:-\S+\s+)*("[^"]*"|\S+)/g)].map((match) => match[1]);
  assert.ok(templates.length > 0, 'expected at least one mktemp call');
  const tmpdirPrefix = '"' + '$' + '{TMPDIR:-/tmp}/';
  for (const template of templates) {
    assert.ok(template.startsWith(tmpdirPrefix), 'mktemp must use TMPDIR: ' + template);
    assert.match(template, /X{6,}"$/, 'mktemp template must end in X: ' + template);
  }
});

run('hook-helpers');
