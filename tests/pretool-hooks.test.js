'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const os = require('node:os');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');
const { ROOT, hookPath, runHook, mkRepo, runHook: runHookRaw } = require('./_lib/hookharness');

// --- pretool agent model floor ---

const HOOK = 'pretool-agent-model-floor.sh';
const FLOORED = [
  'fast-worker', 'qa-executor', 'smoke-tester',
  'tdd-guide', 'doc-updater', 'refactor-cleaner', 'build-resolver',
];
const ALLOWED = ['sonnet', 'opus', 'fable'];

function dispatch(input, options = {}) {
  return runHook(HOOK, {
    payload: { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: input },
    cwd: ROOT,
    ...options,
  });
}

function assertPasses(result) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
}

function assertBlocked(result, role, model) {
  assert.strictEqual(result.status, 2, `expected block, got ${result.status}: ${result.stderr}`);
  assert.ok(result.stderr.includes(role), result.stderr);
  assert.ok(result.stderr.includes(model), result.stderr);
  for (const allowed of ALLOWED) assert.ok(result.stderr.includes(allowed), result.stderr);
  assert.match(result.stderr, /omit/i);
}

for (const role of FLOORED) {
  test(`${role} with model haiku is blocked`, () => {
    assertBlocked(dispatch({ subagent_type: role, model: 'haiku' }), role, 'haiku');
  });

  test(`dhpk:${role} with model haiku is blocked`, () => {
    assertBlocked(dispatch({ subagent_type: `dhpk:${role}`, model: 'haiku' }), role, 'haiku');
  });

  test(`${role} with an unknown model string is blocked`, () => {
    assertBlocked(dispatch({ subagent_type: role, model: 'mystery-9' }), role, 'mystery-9');
  });

  for (const model of ALLOWED) {
    test(`${role} with model ${model} passes`, () => {
      assertPasses(dispatch({ subagent_type: role, model }));
    });
  }

  test(`${role} without a model passes`, () => {
    assertPasses(dispatch({ subagent_type: role }));
  });

  test(`${role} with an empty model passes`, () => {
    assertPasses(dispatch({ subagent_type: role, model: '' }));
  });
}

test('roles outside the floor pass with model haiku', () => {
  for (const role of ['Explore', 'doc-reviewer', 'dhpk:doc-reviewer', 'quick-worker']) {
    assertPasses(dispatch({ subagent_type: role, model: 'haiku' }));
  }
});

test('role comparison is literal: a different case or suffix is not floored', () => {
  assertPasses(dispatch({ subagent_type: 'Fast-Worker', model: 'haiku' }));
  assertPasses(dispatch({ subagent_type: 'fast-worker-2', model: 'haiku' }));
});

test('a payload without subagent_type passes', () => {
  assertPasses(dispatch({ model: 'haiku' }));
});

test('an empty payload and invalid JSON pass', () => {
  assertPasses(runHook(HOOK, { payload: '', cwd: ROOT }));
  assertPasses(runHook(HOOK, { payload: '{not json', cwd: ROOT }));
});

test('profile minimal passes a floored role with haiku', () => {
  assertPasses(dispatch({ subagent_type: 'qa-executor', model: 'haiku' }, { profile: 'minimal' }));
});

test('profile strict still blocks a floored role with haiku', () => {
  assertBlocked(dispatch({ subagent_type: 'smoke-tester', model: 'haiku' }, { profile: 'strict' }), 'smoke-tester', 'haiku');
});

// Contract: block only a JSON string model outside the allowed set. Any other JSON type fails open.
test('qa-executor with a null model passes', () => {
  assertPasses(dispatch({ subagent_type: 'qa-executor', model: null }));
});

for (const [label, model] of [['false', false], ['true', true], ['a number', 5], ['an object', { a: 1 }], ['an array', ['haiku']]]) {
  test(`qa-executor with model ${label} passes`, () => {
    assertPasses(dispatch({ subagent_type: 'qa-executor', model }));
  });
}

test('a non-string subagent_type with model haiku passes', () => {
  assertPasses(dispatch({ subagent_type: 5, model: 'haiku' }));
});

// Parser parity: the verdict must not depend on which parser is installed.
const PARSER_PATH_TOOLS = ['bash', 'dirname', 'cat', 'git', 'tr'];

function resolvable(name) {
  return spawnSync('bash', ['-c', 'command -v -- "$1"', 'probe', name], { encoding: 'utf8' }).status === 0;
}

function withOnlyParser(parser, fn) {
  const toolsDir = buildToolsOnlyDir(parser ? [...PARSER_PATH_TOOLS, parser] : PARSER_PATH_TOOLS);
  try {
    fn({ PATH: toolsDir });
  } finally {
    fs.rmSync(toolsDir, { recursive: true, force: true });
  }
}

function assertParserVerdicts(env) {
  assertPasses(dispatch({ subagent_type: 'qa-executor', model: null }, { env }));
  assertPasses(dispatch({ subagent_type: 'qa-executor', model: false }, { env }));
  assertBlocked(dispatch({ subagent_type: 'qa-executor', model: 'haiku' }, { env }), 'qa-executor', 'haiku');
}

test('python3 only: a null model passes and haiku is blocked', () => {
  withOnlyParser('python3', assertParserVerdicts);
});

if (resolvable('jq')) {
  test('jq only: a null model passes and haiku is blocked', () => {
    withOnlyParser('jq', assertParserVerdicts);
  });
} else {
  console.log('SKIP jq only parser parity: jq is not installed on this machine');
}

test('neither jq nor python3 on PATH: haiku passes (fail open)', () => {
  withOnlyParser(null, (env) => {
    assertPasses(dispatch({ subagent_type: 'qa-executor', model: 'haiku' }, { env }));
  });
});

// Parity: the guard's role list and the tier map's floor phrase must agree.
const PHRASE = 'do not pass `model: haiku`';

function guardRoles() {
  const source = fs.readFileSync(hookPath(HOOK), 'utf8');
  const match = source.match(/^FLOORED_ROLES="([^"]*)"$/m);
  assert.ok(match, 'the guard must declare FLOORED_ROLES="..." on one line');
  return match[1].split(/\s+/).filter(Boolean);
}

function floorRows() {
  const text = fs.readFileSync(path.join(ROOT, 'rules', 'model-economics.md'), 'utf8');
  return text.split('\n').filter((line) => line.startsWith('|') && line.includes(PHRASE));
}

test('every role in the guard is named in a tier map row carrying the floor phrase', () => {
  const rows = floorRows();
  assert.ok(rows.length > 0, 'no tier map row carries the floor phrase');
  const roles = guardRoles();
  assert.ok(roles.length > 0);
  for (const role of roles) {
    assert.ok(rows.some((row) => row.includes(`\`${role}\``)), `guard role ${role} is not named in a floor row of rules/model-economics.md`);
  }
});

test('every tier map row with the floor phrase names at least one guard role', () => {
  const roles = guardRoles();
  for (const row of floorRows()) {
    assert.ok(roles.some((role) => row.includes(`\`${role}\``)), `floor row names no guard role: ${row}`);
  }
});

test('the guard list matches the floored roles named by the tier map', () => {
  assert.deepStrictEqual([...guardRoles()].sort(), [...FLOORED].sort());
});

// --- pretool branch safety dedup ---

// D5 regression: pretool-git-gate.sh's branch-safety slot (merged from
// pretool-branch-safety.sh) warn mode must dedup the "[branch-safety]
// REMINDER" systemMessage to once per session per (branch, protected-list),
// using a SESSION-scoped tmp state file (not a durable repo file). Keying on
// a hash of the protected list too means a mid-session protected_branches
// config change re-arms the reminder for a newly-protected branch. block
// mode is NOT deduped — every rejected command must always explain itself.

const SAFETY_DEDUP_HOOK = 'pretool-git-gate.sh';

function mkTempRepo() {
  // realpath: on macOS os.tmpdir() lives under a /var symlink to /private/var;
  // the hook derives ROOT via `git rev-parse --show-toplevel` which resolves
  // symlinks, so an unresolved path here could cause mismatches downstream.
  const dir = mkRepo({ prefix: 'dhpk-bs-repo-', gitConfig: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  spawnSync('git', ['add', '.'], { cwd: dir });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  // Ensure the branch is named 'main' (a default-protected branch) regardless
  // of the environment's init.defaultBranch setting.
  spawnSync('git', ['branch', '-M', 'main'], { cwd: dir });
  return dir;
}

function runHookSafetyDedup(cwd, tmpdir, extraEnv, sessionId = 'testsess1', command = 'git commit -m x') {
  const payload = {
    session_id: sessionId,
    tool_input: { command },
  };
  return runHookRaw(SAFETY_DEDUP_HOOK, {
    cwd,
    payload,
    env: { TMPDIR: tmpdir, ...extraEnv },
    deleteEnv: ['DHPK_BRANCH_SAFETY', 'CLAUDE_PLUGIN_OPTION_PROTECTED_BRANCHES'],
  });
}

test('warn mode dedups the REMINDER to once per session (5.1)', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const first = runHookSafetyDedup(repo, stateDir, {});
    assert.strictEqual(first.status, 0, `first run exited non-zero: ${first.stderr}`);
    assert.ok(first.stdout.includes('[branch-safety] REMINDER'),
      `first run should warn; stdout: ${first.stdout}`);

    const second = runHookSafetyDedup(repo, stateDir, {});
    assert.strictEqual(second.status, 0, `second run exited non-zero: ${second.stderr}`);
    assert.ok(!second.stdout.includes('[branch-safety] REMINDER'),
      `second run should be deduped (no REMINDER); stdout: ${second.stdout}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('warn reminder state is isolated between session IDs', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const firstSession = runHookSafetyDedup(repo, stateDir, {}, 'session-one');
    assert.strictEqual(firstSession.status, 0, `first session exited non-zero: ${firstSession.stderr}`);
    assert.ok(firstSession.stdout.includes('[branch-safety] REMINDER'),
      `first session should warn; stdout: ${firstSession.stdout}`);

    const repeatedFirstSession = runHookSafetyDedup(repo, stateDir, {}, 'session-one');
    assert.strictEqual(repeatedFirstSession.status, 0, `repeated first session exited non-zero: ${repeatedFirstSession.stderr}`);
    assert.ok(!repeatedFirstSession.stdout.includes('[branch-safety] REMINDER'),
      `first session should dedup its repeat; stdout: ${repeatedFirstSession.stdout}`);

    const secondSession = runHookSafetyDedup(repo, stateDir, {}, 'session-two');
    assert.strictEqual(secondSession.status, 0, `second session exited non-zero: ${secondSession.stderr}`);
    assert.ok(secondSession.stdout.includes('[branch-safety] REMINDER'),
      `second session must receive its own reminder; stdout: ${secondSession.stdout}`);
    assert.ok(fs.existsSync(path.join(stateDir, 'dhpk-branch-safety-session-one.state')));
    assert.ok(fs.existsSync(path.join(stateDir, 'dhpk-branch-safety-session-two.state')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('changing protected_branches mid-session re-arms the reminder (5.2)', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const first = runHookSafetyDedup(repo, stateDir, {});
    assert.strictEqual(first.status, 0, `first run exited non-zero: ${first.stderr}`);
    assert.ok(first.stdout.includes('[branch-safety] REMINDER'),
      `first run should warn; stdout: ${first.stdout}`);

    const second = runHookSafetyDedup(repo, stateDir, {});
    assert.ok(!second.stdout.includes('[branch-safety] REMINDER'),
      `second run should be deduped; stdout: ${second.stdout}`);

    const third = runHookSafetyDedup(repo, stateDir, {
      CLAUDE_PLUGIN_OPTION_PROTECTED_BRANCHES: 'main,release/*,foo/*',
    });
    assert.strictEqual(third.status, 0, `third run exited non-zero: ${third.stderr}`);
    assert.ok(third.stdout.includes('[branch-safety] REMINDER'),
      `third run (changed protected list) should re-warn; stdout: ${third.stdout}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('block mode is never deduped (5.3)', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const first = runHookSafetyDedup(repo, stateDir, { DHPK_BRANCH_SAFETY: 'block' });
    assert.strictEqual(first.status, 2, `first run should exit 2; stderr: ${first.stderr}`);
    assert.ok(first.stderr.includes('BLOCKED'),
      `first run stderr should contain BLOCKED; stderr: ${first.stderr}`);

    const second = runHookSafetyDedup(repo, stateDir, { DHPK_BRANCH_SAFETY: 'block' });
    assert.strictEqual(second.status, 2, `second run should also exit 2; stderr: ${second.stderr}`);
    assert.ok(second.stderr.includes('BLOCKED'),
      `second run stderr should also contain BLOCKED (no dedup in block mode); stderr: ${second.stderr}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('git -C uses that repository and not the session checkout', () => {
  const session = mkTempRepo();
  const other = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    spawnSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: other });
    const elsewhere = runHookSafetyDedup(session, stateDir, {}, 'sess-target', `git -C ${other} commit -m x`);
    assert.strictEqual(elsewhere.status, 0, elsewhere.stderr);
    assert.ok(!elsewhere.stdout.includes('[branch-safety] REMINDER'), elsewhere.stdout);

    const here = runHookSafetyDedup(session, stateDir, {}, 'sess-target-here', 'git commit -m x');
    assert.strictEqual(here.status, 0, here.stderr);
    assert.ok(here.stdout.includes('[branch-safety] REMINDER'), here.stdout);
  } finally {
    fs.rmSync(session, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a commit message of --dry-run does not skip the protected-branch check', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const res = runHookSafetyDedup(repo, stateDir, { DHPK_BRANCH_SAFETY: 'block' }, 'sess-msg-dry', 'git commit -m "--dry-run"');
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /BLOCKED/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a dry-run segment does not exempt a later commit', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const res = runHookSafetyDedup(repo, stateDir, {}, 'sess-dry', 'git commit --dry-run; git commit -m x');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('[branch-safety] REMINDER'), res.stdout);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('commit-tree alone does not warn, and an unknown mode is not off', () => {
  const repo = mkTempRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bs-state-'));
  try {
    const plumbing = runHookSafetyDedup(repo, stateDir, {}, 'sess-tree', 'git commit-tree HEAD');
    assert.strictEqual(plumbing.status, 0, plumbing.stderr);
    assert.ok(!plumbing.stdout.includes('[branch-safety] REMINDER'), plumbing.stdout);

    const unknown = runHookSafetyDedup(repo, stateDir, { DHPK_BRANCH_SAFETY: 'disabled' }, 'sess-typo');
    assert.strictEqual(unknown.status, 0, unknown.stderr);
    assert.match(unknown.stderr, /branch_safety value 'disabled'/);
    assert.ok(unknown.stdout.includes('[branch-safety] REMINDER'), unknown.stdout);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// --- pre agent warmstart ---

// Observable subprocess coverage for pre-agent-warmstart.sh. The opt-out path
// emits an empty object before payload parsing and writes no files; it still
// reads project config while resolving the opt-in setting.

const AGENT_WARMSTART_ROOT = path.join(__dirname, '..');
const AGENT_WARMSTART_HOOK = path.join(AGENT_WARMSTART_ROOT, 'scripts', 'hooks', 'pre-agent-warmstart.sh');

function withScratchProject(callback) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-paw-')));
  try {
    return callback(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function invoke(scratch, role, prompt = '') {
  const payload = JSON.stringify({ tool_input: { subagent_type: role, prompt } });
  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_OPTION_AGENT_WARMSTART_ENABLED;
  delete env.DHPK_AGENT_WARMSTART;
  env.CLAUDE_PROJECT_DIR = scratch;
  env.CLAUDE_PLUGIN_OPTION_HOOK_PROFILE = 'standard';
  env.DHPK_AGENT_WARMSTART = '1';
  return spawnSync('bash', ['-c', 'printf %s "$1" | bash "$2"', '_', payload, AGENT_WARMSTART_HOOK], {
    cwd: scratch,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
}

function parseOutput(res) {
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
  return parsed.hookSpecificOutput.additionalContext;
}

function bodyOf(context) {
  const header = context.indexOf('\n', context.indexOf('[warmstart]'));
  const footer = context.lastIndexOf('\n</parent-session-context>');
  assert.ok(header >= 0 && footer > header, `unexpected context envelope: ${context}`);
  return context.slice(header + 1, footer);
}

function seedProjectContext(scratch) {
  fs.mkdirSync(path.join(scratch, 'openspec', 'changes', 'warmstart-demo'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'openspec', 'changes', 'warmstart-demo', 'tasks.md'), [
    '- [x] Confirm current behavior',
    '- [ ] Add observable role coverage',
    '- [ ] Verify the packet budget',
  ].join('\n') + '\n');
  fs.mkdirSync(path.join(scratch, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(scratch, '.claude', 'warmstart-context.md'), 'PROJECT_CONTEXT_SENTINEL '.repeat(80));
}

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', AGENT_WARMSTART_HOOK], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `syntax error: ${res.stderr}`);
});

test('default opt-out returns exactly an empty JSON object for an unreadable payload', () => withScratchProject((scratch) => {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: scratch, CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'standard' };
  delete env.CLAUDE_PLUGIN_OPTION_AGENT_WARMSTART_ENABLED;
  delete env.DHPK_AGENT_WARMSTART;
  const res = spawnSync('bash', ['-c', 'printf %s "$1" | bash "$2"', '_', 'not-json', AGENT_WARMSTART_HOOK], {
    cwd: scratch,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout, '{}');
}));

test('reviewer output excludes handoff and project text and stays within 700 characters', () => withScratchProject((scratch) => {
  seedProjectContext(scratch);
  const context = parseOutput(invoke(scratch, 'code-reviewer', 'HANDOFF_SENTINEL '.repeat(200)));
  const body = bodyOf(context);
  assert.ok(body.length <= 700, `reviewer context exceeded 700 chars (${body.length})`);
  assert.ok(!context.includes('HANDOFF_SENTINEL'), 'reviewers do not receive the supplied handoff');
  assert.ok(!context.includes('PROJECT_CONTEXT_SENTINEL'), 'reviewers do not receive project warmstart text');
  assert.ok(!context.includes('OpenSpec active change:'), 'reviewers do not receive implementation change context');
}));

test('worker output omits OpenSpec context when the handoff names no change, even if a newer change exists', () => withScratchProject((scratch) => {
  seedProjectContext(scratch);
  fs.mkdirSync(path.join(scratch, 'openspec', 'changes', 'unrelated-newer'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'openspec', 'changes', 'unrelated-newer', 'tasks.md'), '- [ ] UNRELATED_TASK\n');
  const context = parseOutput(invoke(scratch, 'fast-worker', 'Apply the literal fix to a.php'));
  assert.ok(!context.includes('OpenSpec active change:'), context);
  assert.ok(!context.includes('UNRELATED_TASK'), context);
  assert.ok(context.includes('Handoff packet: Apply the literal fix'), context);
}));

test('worker OpenSpec context follows the change named in the handoff, not the newest change', () => withScratchProject((scratch) => {
  seedProjectContext(scratch);
  fs.mkdirSync(path.join(scratch, 'openspec', 'changes', 'unrelated-newer'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'openspec', 'changes', 'unrelated-newer', 'tasks.md'), '- [ ] UNRELATED_TASK\n');
  const context = parseOutput(invoke(scratch, 'quick-worker', 'Implement task 2 of openspec/changes/warmstart-demo'));
  assert.ok(context.includes('OpenSpec active change: openspec/changes/warmstart-demo'), context);
  assert.ok(!context.includes('UNRELATED_TASK'), context);
  assert.ok(context.includes('Handoff packet: Implement task 2'), 'quick-worker is a worker role and receives the handoff');
}));

test('worker output includes task and handoff context and is capped at 1400 characters', () => withScratchProject((scratch) => {
  seedProjectContext(scratch);
  const context = parseOutput(invoke(scratch, 'worker', 'warmstart-demo ' + 'HANDOFF_SENTINEL '.repeat(200)));
  const body = bodyOf(context);
  assert.ok(body.includes('OpenSpec active change: openspec/changes/warmstart-demo'));
  assert.ok(body.includes('Tasks (first 3): - [x] Confirm current behavior'));
  assert.ok(context.includes('Handoff packet: warmstart-demo HANDOFF_SENTINEL'));
  assert.strictEqual(body.length, 1400, `expected worker cap, got ${body.length}`);
  assert.ok(body.endsWith('...'), 'truncated worker packet should end with an ellipsis');
}));

test('explorer receives only its routing reminder within the 500-character budget', () => withScratchProject((scratch) => {
  seedProjectContext(scratch);
  const context = parseOutput(invoke(scratch, 'explorer', 'HANDOFF_SENTINEL '.repeat(200)));
  const body = bodyOf(context);
  assert.ok(body.includes('Tool routing: prefer semantic code tools'));
  assert.ok(body.length <= 500, `explorer context exceeded 500 chars (${body.length})`);
  assert.ok(!context.includes('HANDOFF_SENTINEL'));
  assert.ok(!context.includes('PROJECT_CONTEXT_SENTINEL'));
  assert.ok(!context.includes('OpenSpec active change:'));
}));

test('monitor receives process identity only within the 300-character budget', () => withScratchProject((scratch) => {
  seedProjectContext(scratch);
  const context = parseOutput(invoke(scratch, 'monitor', 'HANDOFF_SENTINEL '.repeat(200)));
  const body = bodyOf(context);
  assert.ok(body.includes('Agent role: monitor; preserve process identity and report state only'));
  assert.ok(body.length <= 300, `monitor context exceeded 300 chars (${body.length})`);
  assert.ok(!context.includes('HANDOFF_SENTINEL'));
  assert.ok(!context.includes('PROJECT_CONTEXT_SENTINEL'));
  assert.ok(!context.includes('OpenSpec active change:'));
}));

test('routing hint names this package absolute path, not CLAUDE_PLUGIN_ROOT', () => {
  withScratchProject((scratch) => {
    const foreign = path.join(scratch, 'foreign plugin');
    fs.mkdirSync(foreign);
    const payload = JSON.stringify({ tool_input: { subagent_type: 'explorer', prompt: '' } });
    const env = { ...process.env, CLAUDE_PROJECT_DIR: scratch, CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'standard',
      DHPK_AGENT_WARMSTART: '1', CLAUDE_PLUGIN_ROOT: foreign };
    const res = spawnSync('bash', ['-c', 'printf %s "$1" | bash "$2"', '_', payload, AGENT_WARMSTART_HOOK], {
      cwd: scratch, env, encoding: 'utf8', timeout: 10000,
    });
    const context = parseOutput(res);
    const expected = path.join(fs.realpathSync(AGENT_WARMSTART_ROOT), 'rules', 'tool-routing.md');
    assert.ok(context.includes(`(see ${expected})`), context);
    assert.ok(!context.includes('${CLAUDE_PLUGIN_ROOT}'), context);
    assert.ok(!context.includes(foreign), context);
  });
});

run('pretool-hooks');
