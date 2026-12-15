'use strict';

// Core SessionStart prints a fixed, short dispatch delta (#1297). Stack module
// activation belongs to the separate dhpk-stacks SessionStart hook. It must
// not create lifecycle artifacts or run health or
// orchestration diagnostics.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'scripts', 'hooks', 'session-start.sh');
const DELTA_PREFIX = '[dhpk dispatch] ';
const NO_LEDGER_OUTPUT = [
  '[dhpk dispatch] Explore: always pass model: "haiku" and effort: "low" on the Agent call; send it read-only lookups (3 or more grep or read steps in a row, FAIL lines in a test or CI log, issue or PR state checks); never use Explore for review or judgment.',
  '[dhpk dispatch] A skill that only says "dispatch a sub-agent": review → code-reviewer, implementation → fast-worker, docs → docs-writer, DEV QA → qa-executor, search → Explore (haiku, low).',
  '[dhpk dispatch] Omit model and effort for a dhpk role with a Role Default in its frontmatter (flow-guide implementation-dispatch). A general-purpose dispatch must pass an explicit model, and never haiku for file edits. qa-executor and smoke-tester issue verdicts: never pass haiku.',
  '[dhpk dispatch] Before each dispatch: structure decision → architect, root cause during implementation → deep-reasoner; keep the Role Default unless the problem needs a raise (model-economics "Raise effort before changing roles"); ask the user before a 3rd raise in one session.',
  '[dhpk dispatch] Never stash, checkout, reset, or overwrite changes you did not make on your own initiative; on an explicit user request, first say they are not yours and offer a separate worktree, then comply.',
  '[dhpk dispatch] Verify a worker handoff with `node ${CLAUDE_PLUGIN_ROOT}/scripts/cli-dispatch/verify-handoff.js` (per-file sha256 receipt) before accepting it.',
  '[dhpk dispatch] Escalation and low-first rules: rules/model-economics.md (SSOT).',
].join('\n') + '\n';

function runInScratch(modules, ledgerNames = [], otherCheckpointEntries = []) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ss-')));
  spawnSync('git', ['init', '-q'], { cwd: scratch });
  try {
    if (ledgerNames.length > 0 || otherCheckpointEntries.length > 0) {
      const checkpointDir = path.join(scratch, '.claude', 'artifacts', 'checkpoints');
      fs.mkdirSync(checkpointDir, { recursive: true });
      for (const name of ledgerNames) fs.writeFileSync(path.join(checkpointDir, name), '# Batch Ledger\n');
      for (const entry of otherCheckpointEntries) {
        const entryPath = path.join(checkpointDir, entry.name);
        if (entry.type === 'directory') fs.mkdirSync(entryPath, { recursive: true });
        else fs.writeFileSync(entryPath, entry.content || 'not a ledger\n');
      }
    }
    const env = {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: ROOT,
      CLAUDE_PROJECT_DIR: scratch,
      CLAUDE_PLUGIN_OPTION_MODULES: modules || '',
      DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(scratch, 'missing-global-settings.json'),
    };
    const res = spawnSync('bash', ['-c', 'printf %s "$P" | bash "$1"', '_', HOOK], {
      cwd: scratch,
      env: { ...env, P: JSON.stringify({ source: 'startup' }) },
      encoding: 'utf8',
      timeout: 10000,
    });
    return { scratch, res };
  } catch (error) {
    fs.rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', HOOK], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `syntax error: ${res.stderr}`);
});

test('no configured modules prints only the dispatch delta and creates no lifecycle artifacts', () => {
  const { scratch, res } = runInScratch('');
  try {
    assert.strictEqual(res.status, 0, res.stderr);
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length > 0 && lines.every((line) => line.startsWith(DELTA_PREFIX)),
      `unexpected SessionStart output: ${res.stdout}`);
    assert.strictEqual(res.stdout, NO_LEDGER_OUTPUT, 'no-ledger output must remain byte-for-byte unchanged');
    assert.ok(!fs.existsSync(path.join(scratch, '.claude', 'artifacts')),
      'module activation must not create session snapshots or lifecycle artifacts');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('session-start lists each existing batch ledger within its configured timeout', () => {
  const budgetMs = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'))
    .hooks.SessionStart[0].hooks[0].timeout * 1000;
  const started = Date.now();
  const { scratch, res } = runInScratch('', ['batch-ledger-alpha.md', 'batch-ledger-beta.md']);
  const elapsed = Date.now() - started;
  try {
    assert.strictEqual(res.status, 0, res.stderr);
    for (const name of ['batch-ledger-alpha.md', 'batch-ledger-beta.md']) {
      const absoluteLedgerPath = path.join(scratch, '.claude', 'artifacts', 'checkpoints', name);
      assert.ok(res.stdout.includes(`${DELTA_PREFIX}Batch Ledger: ${absoluteLedgerPath}`), res.stdout);
    }
    assert.ok(elapsed < budgetMs, `hook took ${elapsed}ms, budget ${budgetMs}ms`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('session-start ignores checkpoint directories and non-Markdown ledger names', () => {
  const { scratch, res } = runInScratch('', [], [
    { name: 'batch-ledger-dir.md', type: 'directory' },
    { name: 'batch-ledger-x.txt', type: 'file' },
  ]);
  try {
    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /batch-ledger-dir\.md|batch-ledger-x\.txt/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('dispatch delta is 4-7 lines, points at the model-economics SSOT, and carries the dispatch rules', () => {
  const { scratch, res } = runInScratch('');
  try {
    const delta = res.stdout.split(/\r?\n/).filter((line) => line.startsWith(DELTA_PREFIX));
    assert.ok(delta.length >= 4 && delta.length <= 7, `delta has ${delta.length} lines`);
    const text = delta.join('\n');
    assert.ok(text.includes('rules/model-economics.md'), 'missing SSOT pointer');
    assert.ok(text.includes('Explore') && text.includes('model: "haiku"') && text.includes('effort: "low"'), text);
    assert.ok(/never haiku for file edits/.test(text), text);
    for (const role of ['code-reviewer', 'fast-worker', 'docs-writer', 'qa-executor']) {
      assert.ok(text.includes(role), `missing ${role}`);
    }
    assert.ok(!text.includes('quick-worker'), 'quick-worker is explicit-only and must not be routed in the delta');
    assert.ok(delta.some((line) => /never stash, checkout, reset, or overwrite changes you did not make on your own initiative; on an explicit user request, first say they are not yours and offer a separate worktree, then comply/i.test(line)), text);
    assert.ok(delta.some((line) => line.includes('verify-handoff') && line.includes('${CLAUDE_PLUGIN_ROOT}/scripts/cli-dispatch/verify-handoff.js') && line.includes('sha256')), text);
    // #1298: dispatch-time role decision, compact, with the raise rule and the 3rd-raise ask.
    assert.ok(delta.some((line) => line.includes('structure decision') && line.includes('architect')
      && line.includes('deep-reasoner') && line.includes('Role Default')
      && line.includes('Raise effort before changing roles') && line.includes('3rd raise')), text);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('dispatch delta forbids haiku for qa-executor and smoke-tester (#1809)', () => {
  const { scratch, res } = runInScratch('');
  try {
    const delta = res.stdout.split(/\r?\n/).filter((line) => line.startsWith(DELTA_PREFIX));
    assert.ok(delta.some((line) => line.includes('qa-executor') && line.includes('smoke-tester')
      && /(never|must not)[^.]*haiku|haiku[^.]*(never|must not)/i.test(line)), delta.join('\n'));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('model-economics tier map pins qa-executor and smoke-tester at sonnet medium without haiku (#1809)', () => {
  const text = fs.readFileSync(path.join(ROOT, 'rules', 'model-economics.md'), 'utf8');
  const row = text.split('\n').find((line) => line.startsWith('|') && line.includes('`qa-executor`') && line.includes('`smoke-tester`'));
  assert.ok(row, 'tier map row naming qa-executor and smoke-tester missing');
  for (const agent of ['qa-executor', 'smoke-tester']) {
    const fm = fs.readFileSync(path.join(ROOT, 'agents', `${agent}.md`), 'utf8').split(/^---\s*$/m)[1] || '';
    const model = (fm.match(/^model:\s*(\S+)/m) || [])[1];
    const effort = (fm.match(/^effort:\s*(\S+)/m) || [])[1];
    assert.ok(model && effort, `${agent} frontmatter model/effort missing`);
    assert.ok(row.includes(`${model} @ ${effort}`), `${agent} frontmatter ${model} @ ${effort} not in row: ${row}`);
  }
  assert.ok(row.includes('do not pass `model: haiku`'), row);
});

test('delta is emitted with modules configured too, without core module activation, and the hook finishes inside its hooks.json timeout', () => {
  const budgetMs = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'))
    .hooks.SessionStart[0].hooks[0].timeout * 1000;
  const started = Date.now();
  const { scratch, res } = runInScratch('php-5.6');
  const elapsed = Date.now() - started;
  try {
    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /module enabled:/);
    assert.strictEqual(res.stderr, '');
    assert.strictEqual(res.stdout.split(/\r?\n/).filter((line) => line.startsWith(DELTA_PREFIX)).length >= 4, true);
    assert.ok(elapsed < budgetMs, `hook took ${elapsed}ms, budget ${budgetMs}ms`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('explicit canonical dispatch targets are reported without runtime probing', () => {
  const { scratch, res } = runInScratch('');
  try {
    const env = {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: ROOT,
      CLAUDE_PROJECT_DIR: scratch,
      CLAUDE_PLUGIN_OPTION_WORKER_TARGET: 'codex-cli/sol5.6:high',
      DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(scratch, 'missing-global-settings.json'),
    };
    const report = spawnSync('bash', ['-c', 'bash "$1"', '_', HOOK], {
      cwd: scratch,
      env,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(report.status, 0, report.stderr);
    const prefix = '[session-start] dispatch config: ';
    const reportLines = report.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
    assert.strictEqual(reportLines.length, 1, report.stdout);
    const line = reportLines[0];
    assert.ok(line.length <= 300, `line is ${line.length} chars`);
    const body = line.slice(prefix.length);
    assert.ok(body.startsWith('worker=codex-cli/sol5.6:high'), body);
    const fullRel = path.join('.claude', 'artifacts', 'sessions', 'dispatch-config.json');
    assert.ok(body.endsWith(`; full: ${fullRel}`), body);
    const written = JSON.parse(fs.readFileSync(path.join(scratch, fullRel), 'utf8'));
    assert.strictEqual(written.schema, 'dhpk.dispatch.config-report.v1');
    assert.ok(!body.includes('{'), 'summary must not embed the JSON report');
    assert.strictEqual(res.status, 0);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('removed model settings print a blocked token on the dispatch config line', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ss-legacy-')));
  spawnSync('git', ['init', '-q'], { cwd: scratch });
  const globalSettings = path.join(scratch, 'missing-global-settings.json');
  try {
    const envOnly = spawnSync('bash', ['-c', 'bash "$1"', '_', HOOK], {
      cwd: scratch,
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: ROOT,
        CLAUDE_PROJECT_DIR: scratch,
        CLAUDE_PLUGIN_OPTION_FAST_WORKER_MODEL: 'sonnet',
        DHPK_DISPATCH_GLOBAL_SETTINGS: globalSettings,
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(envOnly.status, 0, envOnly.stderr);
    const prefix = '[session-start] dispatch config: ';
    const envLines = envOnly.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
    assert.strictEqual(envLines.length, 1, envOnly.stdout);
    assert.ok(envLines[0].length <= 300, `line is ${envLines[0].length} chars`);
    assert.ok(envLines[0].includes('blocked=environment.fast_worker_model->worker_target'), envLines[0]);

    fs.mkdirSync(path.join(scratch, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(scratch, '.claude', 'settings.local.json'), `${JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { fast_worker_model: 'sonnet' } } },
    })}\n`);
    const projectOnly = spawnSync('bash', ['-c', 'bash "$1"', '_', HOOK], {
      cwd: scratch,
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: ROOT,
        CLAUDE_PROJECT_DIR: scratch,
        DHPK_DISPATCH_GLOBAL_SETTINGS: globalSettings,
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(projectOnly.status, 0, projectOnly.stderr);
    const projectLines = projectOnly.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
    assert.strictEqual(projectLines.length, 1, projectOnly.stdout);
    assert.ok(projectLines[0].length <= 300, `line is ${projectLines[0].length} chars`);
    assert.ok(projectLines[0].includes('blocked=project.fast_worker_model->worker_target'), projectLines[0]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('configured modules are not validated by the core hook', () => {
  const { scratch, res } = runInScratch('php-5.6,not-a-module,php-5.6');
  try {
    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /module enabled:/);
    assert.strictEqual(res.stderr, '');
    assert.ok(!res.stdout.includes('snapshot') && !res.stdout.includes('orchestration'), res.stdout);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// Ledger classification (#1848): malformed, finished, or open, from local refs only.
const LEDGER_NAME = 'batch-ledger-x.md';
const WELL_FORMED_HEADER = '| task | worker | branch | worktree | next step |\n| --- | --- | --- | --- | --- |\n';

function wellFormedLedger(branchCells) {
  const rows = branchCells.map((cell, i) => `| #${i} thing | fast-worker | ${cell} | /tmp/wt${i} | continue |\n`).join('');
  return `# Batch ledger: test\n\n## Tasks\n\nProse before the table.\n\n${WELL_FORMED_HEADER}${rows}\n## Open decisions\n\n- none\n\n## Resume\n\nResume the batch.\n`;
}

function git(cwd, args) {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
}

function classify(content, { init = true, prepare = null } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ss-ledger-')));
  try {
    if (init) {
      git(scratch, ['init', '-q']);
      git(scratch, ['commit', '--allow-empty', '-q', '-m', 'init']);
    }
    if (prepare) prepare(scratch);
    const dir = path.join(scratch, '.claude', 'artifacts', 'checkpoints');
    fs.mkdirSync(dir, { recursive: true });
    const ledgerPath = path.join(dir, LEDGER_NAME);
    fs.writeFileSync(ledgerPath, content);
    const res = spawnSync('bash', ['-c', 'printf %s "$P" | bash "$1"', '_', HOOK], {
      cwd: scratch,
      env: {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: ROOT,
        CLAUDE_PROJECT_DIR: scratch,
        CLAUDE_PLUGIN_OPTION_MODULES: '',
        DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(scratch, 'missing-global-settings.json'),
        P: JSON.stringify({ source: 'startup' }),
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    const lines = res.stdout.split(/\r?\n/).filter((line) => line.includes('Batch Ledger:'));
    return { scratch, ledgerPath, lines, openLine: `${DELTA_PREFIX}Batch Ledger: ${ledgerPath}` };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test('a ledger without a Tasks heading is reported malformed with the headings, columns, and path', () => {
  const content = '# Batch ledger: #1808 to #1812\n\nStatus: **COMPLETE**\n\n'
    + '| task | branch | PR | final HEAD | merge commit | status |\n| --- | --- | --- | --- | --- | --- |\n'
    + '| #1808 | fix/1808 | #1813 | `abc` | `def` | MERGED |\n';
  const { lines, ledgerPath } = classify(content);
  assert.strictEqual(lines.length, 1, lines.join('\n'));
  assert.ok(lines[0].startsWith(`${DELTA_PREFIX}Batch Ledger: ${ledgerPath}`), lines[0]);
  assert.ok(/malformed/.test(lines[0]), lines[0]);
  for (const word of ['Tasks', 'Open decisions', 'Resume', 'task', 'worker', 'branch', 'worktree', 'next step']) {
    assert.ok(lines[0].includes(word), `${word} missing: ${lines[0]}`);
  }
});

test('a ledger with the wrong table columns and extra headings is reported malformed', () => {
  const content = '# Batch ledger: #1818 to #1820\n\nStatus: **COMPLETE**\n\n'
    + '| task | worker | branch | worktree | HEAD | status |\n| --- | --- | --- | --- | --- | --- |\n'
    + '| #1820 | agy | fix/1820 | issue-1820 | `a538` | MERGED |\n\n'
    + '## Rules for the rest\n\n- one PR at a time\n\n## Resume\n\nscope\n';
  const { lines, openLine } = classify(content);
  assert.strictEqual(lines.length, 1);
  assert.ok(/malformed/.test(lines[0]) && lines[0] !== openLine, lines[0]);
});

test('well-formed headings with a mis-ordered Tasks column are malformed', () => {
  const content = wellFormedLedger(['feature/x']).replace('| task | worker | branch |', '| task | branch | worker |');
  const { lines } = classify(content);
  assert.ok(/malformed/.test(lines[0]), lines[0]);
});

test('a well-formed ledger whose listed branches do not exist is reported finished', () => {
  const { lines, ledgerPath } = classify(wellFormedLedger(['feature/gone-a', 'feature/gone-b']));
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].startsWith(`${DELTA_PREFIX}Batch Ledger: ${ledgerPath}`), lines[0]);
  assert.ok(/no listed branch exists/.test(lines[0]) && /delete/.test(lines[0]), lines[0]);
});

test('a well-formed ledger with one existing local branch stays open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['feature/gone', 'feature/live']), {
    prepare: (scratch) => git(scratch, ['branch', 'feature/live']),
  });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a well-formed ledger whose only existing branch is remote-tracking stays open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['feature/remote-only']), {
    prepare: (scratch) => git(scratch, ['update-ref', 'refs/remotes/origin/feature/remote-only', 'HEAD']),
  });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a well-formed ledger in a non-git root stays open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['feature/gone']), { init: false });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a well-formed ledger with an empty branch column stays open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['', '  ']));
  assert.deepStrictEqual(lines, [openLine]);
});

test('backticks and spaces around a branch cell are ignored', () => {
  const { lines, openLine } = classify(wellFormedLedger(['  `feature/live`  ']), {
    prepare: (scratch) => git(scratch, ['branch', 'feature/live']),
  });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a branch cell with shell metacharacters is compared literally and never evaluated', () => {
  const marker = path.join(os.tmpdir(), `dhpk-ss-side-effect-${process.pid}`);
  fs.rmSync(marker, { force: true });
  try {
    const { lines, scratch } = classify(wellFormedLedger([`$(touch ${marker})`, '`touch ' + marker + '`', '$HOME; touch ' + marker]));
    assert.strictEqual(lines.length, 1);
    assert.ok(!/finished|malformed/.test(lines[0]), lines[0]);
    assert.ok(!fs.existsSync(marker), 'branch cell was evaluated by the shell');
    assert.ok(!fs.existsSync(path.join(scratch, 'x')));
  } finally {
    fs.rmSync(marker, { force: true });
  }
});

for (const cell of ['`feature/live` (pushed)', '`feature/live`, `feature/other`', 'n/a', '-', '—']) {
  test(`a branch cell that is not a plain name (${cell}) keeps the ledger open`, () => {
    const { lines, openLine } = classify(wellFormedLedger([cell]), {
      prepare: (scratch) => git(scratch, ['branch', 'feature/live']),
    });
    assert.deepStrictEqual(lines, [openLine]);
  });
}

test('one plain missing name beside a non-plain cell keeps the ledger open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['feature/gone', 'n/a']));
  assert.deepStrictEqual(lines, [openLine]);
});

test('a row with an escaped pipe (extra cells) keeps the ledger open', () => {
  const content = wellFormedLedger([]).replace(
    '\n## Open decisions',
    '| fix a\\|b | w | feat/x | wt | n |\n\n## Open decisions',
  );
  const { lines, openLine } = classify(content, {
    prepare: (scratch) => git(scratch, ['branch', 'feat/x']),
  });
  assert.deepStrictEqual(lines, [openLine]);
});

test('an all-digit branch cell keeps the ledger open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['1234']));
  assert.deepStrictEqual(lines, [openLine]);
});

test('a Tasks heading and table inside a code fence make the ledger malformed', () => {
  const content = '# Batch ledger: test\n\n```markdown\n## Tasks\n\n' + WELL_FORMED_HEADER
    + '| #0 thing | fast-worker | feature/gone | /tmp/wt0 | continue |\n```\n\n'
    + '## Open decisions\n\n- none\n\n## Resume\n\nResume the batch.\n';
  const { lines } = classify(content);
  assert.strictEqual(lines.length, 1);
  assert.ok(/malformed/.test(lines[0]), lines[0]);
});

const TAIL_SECTIONS = '## Open decisions\n\n- none\n\n## Resume\n\nResume the batch.\n';
const FIRST_ROW = '| #0 thing | fast-worker | gone/a | /tmp/wt0 | continue |\n';
const LIVE_ROW = '| b | w | feat/x | wt | n |\n';

for (const [label, between] of [['a blank line', '\n'], ['a note line', '- note\n']]) {
  test(`a table row after ${label} inside Tasks keeps the ledger open`, () => {
    const content = `# Batch ledger: test\n\n## Tasks\n\n${WELL_FORMED_HEADER}${FIRST_ROW}${between}${LIVE_ROW}\n${TAIL_SECTIONS}`;
    const { lines, openLine } = classify(content, {
      prepare: (scratch) => git(scratch, ['branch', 'feat/x']),
    });
    assert.deepStrictEqual(lines, [openLine]);
  });
}

test('a second Tasks section with its own table keeps the ledger open', () => {
  const content = `# Batch ledger: test\n\n## Tasks\n\n${WELL_FORMED_HEADER}${FIRST_ROW}\n## Tasks\n\n${WELL_FORMED_HEADER}${LIVE_ROW}\n${TAIL_SECTIONS}`;
  const { lines, openLine } = classify(content, {
    prepare: (scratch) => git(scratch, ['branch', 'feat/x']),
  });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a tilde line inside a backtick fence does not close it', () => {
  const content = `# Batch ledger: test\n\n## Tasks\n\n${WELL_FORMED_HEADER}${FIRST_ROW}\n`
    + '## Open decisions\n\n- none\n\n```\n~~~\n## Resume\n```\n';
  const { lines } = classify(content);
  assert.strictEqual(lines.length, 1);
  assert.ok(/malformed/.test(lines[0]), lines[0]);
});

test('a trailing paragraph of plain text after the table still lets a finished ledger be reported', () => {
  const content = wellFormedLedger(['gone/a']).replace('\n## Open decisions', '\nClosing remarks without any table.\n\n## Open decisions');
  const { lines } = classify(content);
  assert.strictEqual(lines.length, 1);
  assert.ok(/no listed branch exists/.test(lines[0]), lines[0]);
});

// Rules A-C: every pipe line in Tasks is accounted for, an unclosed fence keeps
// the ledger open, and a branch cell matches loosely (case, slash suffixes).
const GONE_ROW = '| #0 thing | fast-worker | feat/gone | /tmp/wt0 | continue |\n';
const STRAY_ROW = '| t | w | feat/live | wt | n |';
const withLiveBranch = { prepare: (scratch) => git(scratch, ['branch', 'feat/live']) };

function ledgerWithAfterTable(after) {
  return `# Batch ledger: test\n\n## Tasks\n\n${WELL_FORMED_HEADER}${GONE_ROW}${after}\n${TAIL_SECTIONS}`;
}

for (const [label, after] of [
  ['a quoted row', `> ${STRAY_ROW}\n`],
  ['a list-item row', `- ${STRAY_ROW}\n`],
  ['a row without leading or trailing pipe', '\nt | w | feat/live | wt | n\n'],
  ['a row preceded by a no-break space', ` ${STRAY_ROW}\n`],
  ['a row inside a closed code fence', `\n\`\`\`\n${STRAY_ROW}\n\`\`\`\n`],
]) {
  test(`a stray pipe line after the table (${label}) keeps the ledger open`, () => {
    const { lines, openLine } = classify(ledgerWithAfterTable(after), withLiveBranch);
    assert.deepStrictEqual(lines, [openLine]);
  });
}

test('an unclosed code fence in the last section keeps the ledger open', () => {
  const content = '# Batch ledger: test\n\n## Open decisions\n\n- none\n\n## Resume\n\nResume the batch.\n\n'
    + `## Tasks\n\n${WELL_FORMED_HEADER}${GONE_ROW}\n\`\`\`\n${STRAY_ROW}\n`;
  const { lines, openLine } = classify(content, withLiveBranch);
  assert.deepStrictEqual(lines, [openLine]);
});

test('a longer fence holding a shorter fence line cannot hide a second Tasks section', () => {
  const content = `# Batch ledger: test\n\n## Tasks\n\n${WELL_FORMED_HEADER}${GONE_ROW.replace('feat/gone', 'gone')}\n`
    + '## Open decisions\n\n- none\n\n## Resume\n\nResume the batch.\n\n'
    + '````\n```\n````\n\n'
    + `## Tasks\n\n${WELL_FORMED_HEADER}| b | w | feat/x | wt | n |\n\`\`\`\n`;
  const { lines, openLine } = classify(content, { prepare: (scratch) => git(scratch, ['branch', 'feat/x']) });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a closed code fence anywhere keeps an otherwise finished ledger open', () => {
  const content = wellFormedLedger(['feat/gone']).replace('Resume the batch.\n', 'Resume the batch.\n\n```\nplain text\n```\n');
  const { lines, openLine } = classify(content);
  assert.deepStrictEqual(lines, [openLine]);
});

for (const cell of ['refs/heads/feat/live', 'origin/feat/live', 'Feat/Live']) {
  test(`a branch cell written as ${cell} matches the existing branch and keeps the ledger open`, () => {
    const { lines, openLine } = classify(wellFormedLedger([cell]), withLiveBranch);
    assert.deepStrictEqual(lines, [openLine]);
  });
}

test('a ledger with a single missing branch is reported finished', () => {
  const { lines } = classify(wellFormedLedger(['feat/gone']), withLiveBranch);
  assert.strictEqual(lines.length, 1);
  assert.ok(/no listed branch exists/.test(lines[0]), lines[0]);
});

// Any other spelling of a Tasks heading keeps the ledger open (a second section may hold a live branch).
for (const [label, heading] of [
  ['## Tasks ##', '## Tasks ##\n'],
  ['## Tasks:', '## Tasks:\n'],
  ['## tasks', '## tasks\n'],
  ['# Tasks', '# Tasks\n'],
  ['### Tasks', '### Tasks\n'],
  ['a setext Tasks line', 'Tasks\n-----\n'],
]) {
  test(`a second section headed ${label} keeps the ledger open`, () => {
    const content = wellFormedLedger(['feat/gone']) + `\n${heading}\n${WELL_FORMED_HEADER}| t | w | feat/live | wt | n |\n`;
    const { lines, openLine } = classify(content, withLiveBranch);
    assert.deepStrictEqual(lines, [openLine]);
  });
}

test('a ledger whose only Tasks heading is "## Tasks ##" is reported malformed', () => {
  const content = wellFormedLedger(['feat/gone']).replace('## Tasks\n', '## Tasks ##\n');
  const { lines } = classify(content, withLiveBranch);
  assert.strictEqual(lines.length, 1);
  assert.ok(/malformed/.test(lines[0]), lines[0]);
});

test('prose without pipes before and after the table still lets a finished ledger be reported', () => {
  const content = wellFormedLedger(['feat/gone']).replace('\n## Open decisions', '\nNotes after the table.\nMore notes.\n\n## Open decisions');
  const { lines } = classify(content, withLiveBranch);
  assert.strictEqual(lines.length, 1);
  assert.ok(/no listed branch exists/.test(lines[0]), lines[0]);
});

test('a CRLF well-formed ledger with an existing branch stays open', () => {
  const { lines, openLine } = classify(wellFormedLedger(['feature/live']).replace(/\n/g, '\r\n'), {
    prepare: (scratch) => git(scratch, ['branch', 'feature/live']),
  });
  assert.deepStrictEqual(lines, [openLine]);
});

test('a remote HEAD symref does not make a ledger naming HEAD open', () => {
  const { lines } = classify(wellFormedLedger(['HEAD']), {
    prepare: (scratch) => {
      git(scratch, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      git(scratch, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    },
  });
  assert.ok(/no listed branch exists/.test(lines[0]), lines[0]);
});

test('classification never modifies or deletes the ledger', () => {
  const content = wellFormedLedger(['feature/gone']);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ss-ledger-ro-')));
  try {
    git(scratch, ['init', '-q']);
    const dir = path.join(scratch, '.claude', 'artifacts', 'checkpoints');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, LEDGER_NAME), content);
    const res = spawnSync('bash', ['-c', 'printf %s "$P" | bash "$1"', '_', HOOK], {
      cwd: scratch,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PROJECT_DIR: scratch, DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(scratch, 'none.json'), P: '{}' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fs.readFileSync(path.join(dir, LEDGER_NAME), 'utf8'), content);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});


// Begin merged tests from tests/session-start-advisories.test.js.
{
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DETECT = path.join(ROOT, 'scripts', 'hooks', '_lib', 'detect-stack-hints.sh');
const ADVISE = path.join(ROOT, 'scripts', 'hooks', '_lib', 'advise-once.sh');
const SESSION_START = path.join(ROOT, 'scripts', 'hooks', 'session-start.sh');

function tempRepo() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-stack-hints-')));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  return repo;
}

function detect(repo, modules) {
  return spawnSync('bash', ['-c', '. "$1"; dhpk_detect_stack_mismatch "$2" "$3"', '_', DETECT, repo, modules], {
    encoding: 'utf8',
  });
}

test('PHP modules on a Next+React repo produce one actionable mismatch', () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ dependencies: { next: '^16', react: '^19' } }));
    const res = detect(repo, 'php-5.6,laravel-5.4');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('configured=php-5.6,laravel-5.4'), res.stdout);
    assert.ok(res.stdout.includes('detected=nextjs,react'), res.stdout);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('polyglot manifests with configured PHP and JS families stay silent', () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ dependencies: { next: '^16', react: '^19' } }));
    fs.writeFileSync(path.join(repo, 'composer.json'), JSON.stringify({ require: { php: '^8.2' } }));
    const res = detect(repo, 'php-8.x,nextjs-16,react-19');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), '');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('missing manifests stay silent', () => {
  const repo = tempRepo();
  try {
    const result = detect(repo, 'php-5.6');
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    assert.strictEqual(result.stdout, '');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('dhpk_advise_once emits once per key/session and re-emits for a new session', () => {
  const repo = tempRepo();
  try {
    const script = '. "$1"; if dhpk_advise_once plugin-version; then echo EMIT; fi';
    const invoke = (session) => spawnSync('bash', ['-c', script, '_', ADVISE], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo, DHPK_ADVISE_SESSION_ID: session },
    });
    assert.strictEqual(invoke('one').stdout.trim(), 'EMIT');
    assert.strictEqual(invoke('one').stdout.trim(), '');
    assert.strictEqual(invoke('two').stdout.trim(), 'EMIT');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('dhpk_advise_once falls back to emitting when marker directory creation fails', () => {
  const repo = tempRepo();
  try {
    fs.mkdirSync(path.join(repo, '.claude', 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'artifacts', 'sessions'), 'blocked');
    const res = spawnSync('bash', ['-c', '. "$1"; dhpk_advise_once fallback && echo EMIT', '_', ADVISE], {
      encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo, DHPK_ADVISE_SESSION_ID: 'one' },
    });
    assert.strictEqual(res.stdout.trim(), 'EMIT');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

function sessionStart(repo, session) {
  return spawnSync('bash', ['-c', 'printf %s "$P" | bash "$1"', '_', SESSION_START], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: ROOT,
      CLAUDE_PROJECT_DIR: repo,
      CLAUDE_PLUGIN_OPTION_MODULES: 'php-5.6,laravel-5.4',
      CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'standard',
      DHPK_DISPATCH_GLOBAL_SETTINGS: path.join(repo, 'missing-global-settings.json'),
      P: JSON.stringify({ source: 'startup', session_id: session }),
    },
    timeout: 10000,
  });
}

test('session-start does not run module/manifest advisory inference', () => {
  const repo = tempRepo();
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ dependencies: { next: '^16', react: '^19' } }));
    const result = sessionStart(repo, 'one');
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(!result.stderr.includes('WARN module/manifest mismatch'), result.stderr);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
}
// End merged tests from tests/session-start-advisories.test.js.


// Begin merged tests from tests/trap-sheet-detection.test.js.
{
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const loader = fs.readFileSync(
  path.join(ROOT, 'agent-traps', '_common', 'trap-sheet-loader.md'),
  'utf8'
);
test('DHPK_ACTIVE_MODULES overrides fallback detection', () => {
  assert.ok(loader.includes('read `$DHPK_ACTIVE_MODULES` (comma list) if set; it takes precedence over everything else'));
});

test('fallback detection is limited to project-root manifests and files', () => {
  assert.ok(loader.includes('detect only from PROJECT-ROOT manifests/files via Bash'));
});

test('root package.json emits generic js and Vue dependency keys additionally emit vue', () => {
  assert.ok(loader.includes('a root `package.json` emits the generic `js` signal'));
  assert.ok(loader.includes('a `vue` key present in its `dependencies`, `devDependencies`, or `peerDependencies` additionally emits `vue`'));
});

test('root composer.json or PHP files directly under the root emit php', () => {
  assert.ok(loader.includes('A root `composer.json` or PHP files directly under the repository root (`./*.php`) emits `php`'));
});

test('root xcode project or Swift manifest emits swift and pyproject.toml emits python', () => {
  assert.ok(loader.includes('`*.xcodeproj` / `Package.swift` emits `swift`; `pyproject.toml` emits `python`'));
});

test('next and react remain covered by generic js', () => {
  assert.ok(loader.includes('`next` and `react` keys remain covered by generic `js`'));
});

test('fallback detection does not recurse into vendored trees', () => {
  assert.ok(loader.includes('Detection MUST NOT recurse into `node_modules/`, `vendor/`, or other vendored trees'));
});

test('SessionStart activation is a separate, unchanged mechanism', () => {
  assert.ok(loader.includes("SessionStart's configured/versioned-module activation (`scripts/hooks/session-start.sh`) is a separate, unrelated mechanism and is unchanged by this fallback contract"));
});
}
// End merged tests from tests/trap-sheet-detection.test.js.

run('session-start');
