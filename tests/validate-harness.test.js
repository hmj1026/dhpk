'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkDocs, checkSources, isScanned, main, EXEMPTIONS } = require('../scripts/ci/validate-plugin-root-resolution');
const { reconcileDistribution } = require('../scripts/lib/distribution-inventory');
const { verifyClaudeProjection } = require('../scripts/lib/claude-projection-adapter');

// --- harness ---

// Coverage for scripts/validate/validate-harness.sh — plugin-source-mode
// asset validator. Two parts:
//   1. Behavioral: run it against the REAL repo (read-only checks; it never
//      writes) and assert the documented PASS/WARN/FAIL summary shape.
//   2. Fixture negative case: a scratch plugin-source tree with an agent
//      missing `name:` frontmatter must produce a [FAIL] and exit 1.

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'validate', 'validate-harness.sh');

function createPluginSourceFixture({ rules, routeTable, agentFiles = {}, codexAgentFiles = {}, commandFiles = {} }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-harness-route-fixture-'));
  fs.mkdirSync(path.join(tmp, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fixture' }));
  fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'codex', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'skills', 'flow-guide', 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'skills', 'flow-guide', 'SKILL.md'),
    '---\nname: flow-guide\ndescription: fixture router skill\n---\n',
  );
  fs.mkdirSync(path.join(tmp, 'scripts', 'hooks'), { recursive: true });

  for (const [name, contents] of Object.entries(agentFiles)) {
    fs.writeFileSync(path.join(tmp, 'agents', name), contents);
  }
  for (const [name, contents] of Object.entries(codexAgentFiles)) {
    fs.writeFileSync(path.join(tmp, 'codex', 'agents', name), contents);
  }
  for (const [name, contents] of Object.entries(commandFiles)) {
    fs.writeFileSync(path.join(tmp, 'commands', name), contents);
  }

  if (routeTable !== null) {
    fs.writeFileSync(
      path.join(tmp, 'skills', 'flow-guide', 'references', 'route-table.json'),
      JSON.stringify(routeTable || { schema: 'dhpk.route-table.v2', rules }, null, 2),
    );
  }
  const statusline = path.join(tmp, 'statusline.sh');
  fs.writeFileSync(statusline, '#!/usr/bin/env bash\n');
  fs.chmodSync(statusline, 0o755);
  return tmp;
}

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
});

test('running against the real repo reports the section headers + a PASS/WARN/FAIL summary', () => {
  const res = spawnSync('bash', [SCRIPT], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  // The checked-in repository is expected to be green; only warning-only exit 2
  // is acceptable for this real-repo evidence check.
  assert.ok([0, 2].includes(res.status), `real harness must not fail: exit ${res.status}\n${res.stdout}`);
  assert.ok(res.stdout.includes('== 1. Agents frontmatter =='), 'missing section 1 header');
  assert.ok(res.stdout.includes('== 7. Route table SSOT =='), 'missing section 7 header');
  assert.ok(/^(PASS|PASS \(with warnings\)|FAIL): /m.test(res.stdout), `no summary line found:\n${res.stdout}`);
  assert.doesNotMatch(res.stdout, /^FAIL: /m, 'real harness summary must not be FAIL');
  // Plugin-source mode detection: this repo has agents/ + .claude-plugin/plugin.json at root.
  assert.ok(res.stdout.includes('plugin source 模式'), 'did not detect plugin-source mode for this repo');
  assert.doesNotMatch(res.stdout, /dhpk-(bug-fix|feature-dev|post-dev-test|codex-brainstorm|de-ai-flavor)/, 'real harness must not report retired discovery targets');
});

test('fixture: agent missing name: frontmatter fails section 1 with exit 1', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-harness-fixture-'));
  try {
    fs.mkdirSync(path.join(tmp, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fixture' }));
    fs.mkdirSync(path.join(tmp, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'agents', 'broken.md'), 'description: no name field here\n');
    fs.mkdirSync(path.join(tmp, 'commands'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'statusline.sh'), '#!/usr/bin/env bash\n');
    fs.chmodSync(path.join(tmp, 'statusline.sh'), 0o755);

    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `expected exit 1 (FAIL):\n${res.stdout}`);
    assert.ok(res.stdout.includes('broken.md 缺 name:'), `missing expected FAIL line:\n${res.stdout}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: agent routes resolve from Claude agents or Codex TOML while dhpk routes keep command validation', () => {
  const tmp = createPluginSourceFixture({
    agentFiles: {
      'md-role.md': 'name: md-role\ndescription: fixture agent\nmodel: haiku\ntools: Read\n',
    },
    codexAgentFiles: {
      'toml-role.toml': 'name = "toml-role"\n',
    },
    commandFiles: {
      'verify.md': 'description: fixture command\n',
    },
    rules: [
      { pattern: 'test|測試', label: 'Claude agent route', target: { kind: 'agent', id: 'md-role' } },
      { pattern: 'plan|規劃', label: 'Codex agent route', target: { kind: 'agent', id: 'toml-role' } },
      { pattern: 'verify|驗證', label: 'dhpk command route', target: { kind: 'command', id: 'verify' } },
    ],
  });
  try {
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 0, `expected valid route targets to pass:\n${res.stdout}`);
    assert.match(res.stdout, /route-table 3 條/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: missing agent route target fails without weakening dhpk target checks', () => {
  const tmp = createPluginSourceFixture({
    commandFiles: {
      'verify.md': 'description: fixture command\n',
    },
    rules: [
      { pattern: 'test|測試', label: 'missing agent route', target: { kind: 'agent', id: 'missing-role' } },
      { pattern: 'verify|驗證', label: 'dhpk command route', target: { kind: 'command', id: 'verify' } },
    ],
  });
  try {
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `expected missing agent target to fail:\n${res.stdout}`);
    assert.match(res.stdout, /missing-role/);
    assert.match(res.stdout, /agents\/missing-role\.md or codex\/agents\/missing-role\.toml/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: agent route rejects traversal identifiers before filesystem lookup', () => {
  const tmp = createPluginSourceFixture({
    rules: [
      { pattern: 'test|測試', label: 'traversal agent route', target: { kind: 'agent', id: '../outside' } },
    ],
  });
  try {
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `expected traversal target to fail:\n${res.stdout}`);
    assert.match(res.stdout, /agent target identifier 無效/);
    assert.match(res.stdout, /lowercase kebab-case/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: agent route rejects symlink escapes even when the link target is a regular file', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-harness-agent-outside-'));
  const outsideAgent = path.join(outside, 'escaped.md');
  fs.writeFileSync(outsideAgent, 'name: escaped\ndescription: fixture agent\nmodel: haiku\ntools: Read\n');
  const tmp = createPluginSourceFixture({
    rules: [
      { pattern: 'test|測試', label: 'symlink escape route', target: { kind: 'agent', id: 'escaped' } },
    ],
  });
  try {
    fs.symlinkSync(outsideAgent, path.join(tmp, 'agents', 'escaped.md'));
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `expected symlink escape to fail:\n${res.stdout}`);
    assert.match(res.stdout, /指向不存在的 agent/);
    assert.match(res.stdout, /must resolve to a canonical regular file under its root/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('fixture: agent route accepts a symlink whose canonical target remains under the agent root', () => {
  const tmp = createPluginSourceFixture({
    agentFiles: {
      'real-role.md': 'name: real-role\ndescription: fixture agent\nmodel: haiku\ntools: Read\n',
    },
    rules: [
      { pattern: 'test|測試', label: 'in-root symlink route', target: { kind: 'agent', id: 'linked-role' } },
    ],
  });
  try {
    fs.symlinkSync('real-role.md', path.join(tmp, 'agents', 'linked-role.md'));
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 0, `expected in-root symlink target to pass:\n${res.stdout}`);
    assert.match(res.stdout, /route-table 1 條/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: route pattern and duplicate-target guardrails remain failures', () => {
  const tmp = createPluginSourceFixture({
    commandFiles: {
      'verify.md': 'description: fixture command\n',
    },
    rules: [
      { pattern: '[', label: 'invalid pattern', target: { kind: 'command', id: 'verify' } },
      { pattern: 'verify|驗證', label: 'duplicate target', target: { kind: 'command', id: 'verify' } },
    ],
  });
  try {
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `expected pattern/duplicate checks to fail:\n${res.stdout}`);
    assert.match(res.stdout, /pattern 無法編譯/);
    assert.match(res.stdout, /重複 skill target.*verify/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: missing route-table.json fails closed in plugin-source mode', () => {
  const tmp = createPluginSourceFixture({ routeTable: null, rules: [] });
  try {
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `expected missing route table to fail:\n${res.stdout}`);
    assert.match(res.stdout, /route-table\.json .*缺失|route-table\.json .*不存在/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fixture: wrong or missing route-table schema/rules cannot report PASS', () => {
  const cases = [
    { name: 'wrong schema', routeTable: { schema: 'wrong', rules: [] }, expected: /schema/ },
    { name: 'missing schema', routeTable: { rules: [] }, expected: /schema/ },
    { name: 'missing rules', routeTable: { schema: 'dhpk.route-table.v2' }, expected: /rules/ },
    { name: 'rules is not an array', routeTable: { schema: 'dhpk.route-table.v2', rules: {} }, expected: /rules/ },
    { name: 'empty rules', routeTable: { schema: 'dhpk.route-table.v2', rules: [] }, expected: /rules/ },
  ];
  for (const item of cases) {
    const tmp = createPluginSourceFixture({ routeTable: item.routeTable, rules: [] });
    try {
      const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
      assert.strictEqual(res.status, 1, `${item.name} unexpectedly passed:\n${res.stdout}`);
      assert.match(res.stdout, item.expected, `${item.name} did not identify the malformed route table`);
      assert.doesNotMatch(res.stdout, /PASS: 全部通過|PASS \(with warnings\)/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('fixture: malformed JSON and invalid rule shapes fail closed before route checks', () => {
  const malformed = createPluginSourceFixture({ rules: [] });
  try {
    fs.writeFileSync(path.join(malformed, 'skills', 'flow-guide', 'references', 'route-table.json'), '{"schema":');
    const res = spawnSync('bash', [SCRIPT], { cwd: malformed, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 1, `malformed JSON unexpectedly passed:\n${res.stdout}`);
    assert.match(res.stdout, /valid JSON|parse|schema|route-table/);
  } finally {
    fs.rmSync(malformed, { recursive: true, force: true });
  }

  for (const rules of [[{}], [{ pattern: 'test' }], [{ target: { kind: 'command', id: 'verify' } }], [{ pattern: '', target: { kind: 'command', id: 'verify' }, label: 'bad' }]]) {
    const tmp = createPluginSourceFixture({ rules, commandFiles: { 'verify.md': 'description: fixture\n' } });
    try {
      const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8', timeout: 20000 });
      assert.strictEqual(res.status, 1, `invalid rule unexpectedly passed (${JSON.stringify(rules)}):\n${res.stdout}`);
      assert.match(res.stdout, /rule|pattern|skill|label|rules|target/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('route validation uses one isolated interpreter and fails closed without inventory', () => {
  const rules = ['a', 'b'].map((skillAction) => ({
    pattern: '中文', label: skillAction, target: { kind: 'skill', id: 'flow-guide', skillAction },
  }));
  const tmp = createPluginSourceFixture({ rules });
  try {
    const python = spawnSync('bash', ['-c', 'type -P python3'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(tmp, 'python3'), '#!/bin/sh\necho "$1 $2" >> calls\nexec "' + python + '" "$@"\n', { mode: 0o755 });
    const res = spawnSync('bash', [SCRIPT], {
      cwd: tmp, encoding: 'utf8', env: { ...process.env, PATH: tmp + path.delimiter + process.env.PATH },
    });
    assert.strictEqual(res.status, 1);
    assert.strictEqual(res.stdout.match(/selected skill action is not canonical/g)?.length, 2);
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'calls'), 'utf8'), '-I -S\n');
    fs.unlinkSync(path.join(tmp, 'python3'));
    for (const tool of ['find', 'head', 'grep', 'basename']) {
      const binary = spawnSync('bash', ['-c', 'type -P "$1"', 'bash', tool], { encoding: 'utf8' });
      fs.symlinkSync(binary.stdout.trim(), path.join(tmp, tool));
    }
    const missing = spawnSync('/bin/bash', [SCRIPT], {
      cwd: tmp, encoding: 'utf8', env: { ...process.env, PATH: tmp },
    });
    assert.strictEqual(missing.status, 1);
    assert.match(missing.stdout, /\[FAIL\] python3 不存在/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('canonical actions preserve warning counts and earlier failures', () => {
  const rules = [{ pattern: 'English', label: 'go', target: { kind: 'skill', id: 'flow-guide', skillAction: 'go' } }];
  const tmp = createPluginSourceFixture({ rules, commandFiles: { 'warn.md': '' } });
  try {
    fs.mkdirSync(path.join(tmp, 'manifests'));
    fs.writeFileSync(path.join(tmp, 'manifests/distribution-inventory.json'), JSON.stringify({
      skills: [{ name: 'flow-guide', usage: { actions: [{ id: 'go' }] } }],
    }));
    const runHarness = () => spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8' });
    const warnings = runHarness();
    assert.strictEqual(warnings.status, 2);
    assert.match(warnings.stdout, /PASS \(with warnings\): 2 個警告/);
    fs.writeFileSync(path.join(tmp, 'agents/bad.md'), '');
    const failure = runHarness();
    assert.strictEqual(failure.status, 1);
    assert.match(failure.stdout, /FAIL: 1 個錯誤 \/ 2 個警告/);
    assert.doesNotMatch(failure.stdout, /\[OK\] route-table/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a clean route section keeps its counters private after an earlier failure', () => {
  const tmp = createPluginSourceFixture({
    agentFiles: { 'bad.md': '' },
    rules: [{ pattern: 'guide|引導', label: 'guide', target: { kind: 'skill', id: 'flow-guide' } }],
  });
  try {
    const res = spawnSync('bash', [SCRIPT], { cwd: tmp, encoding: 'utf8' });
    assert.strictEqual(res.status, 1);
    assert.match(res.stdout, /bad\.md 缺 name:/);
    assert.match(res.stdout, /FAIL: 1 個錯誤 \/ 0 個警告/);
    assert.doesNotMatch(res.stdout, /^0 0$/m);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// --- plugin root resolution ---

// Guardrail for ADR 0038: runtime scripts must resolve their package root
// through the shared resolvers, never by reading CLAUDE_PLUGIN_ROOT directly.

function violations(file, source) {
  return checkSources([{ path: file, source }]);
}

const SH = 'scripts/hooks/example.sh';
const JS = 'scripts/lib/example.js';

const SHELL_REJECTS = [
  ['braced read', 'root="${CLAUDE_PLUGIN_ROOT}"'],
  ['default form', 'root="${CLAUDE_PLUGIN_ROOT:-$HOME/x}"'],
  ['alternate form', 'root="${CLAUDE_PLUGIN_ROOT:+set}"'],
  ['bare read', 'cd "$CLAUDE_PLUGIN_ROOT/scripts"'],
  ['env injection', 'CLAUDE_PLUGIN_ROOT="$p" node child.js'],
  ['export injection', 'export CLAUDE_PLUGIN_ROOT=/x'],
];

const JS_REJECTS = [
  ['process.env dot', 'const r = process.env.CLAUDE_PLUGIN_ROOT;'],
  ['destructured env dot', "const r = env.CLAUDE_PLUGIN_ROOT || '';"],
  ['spawn env object key', "spawnSync('x', [], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: root } });"],
  ['quoted object key', "const e = { 'CLAUDE_PLUGIN_ROOT': root };"],
  ['bracket access', "const r = process.env['CLAUDE_PLUGIN_ROOT'];"],
];

for (const [name, line] of SHELL_REJECTS) {
  test(`rejects shell ${name}`, () => {
    const found = violations(SH, `#!/usr/bin/env bash\n${line}\n`);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].file, SH);
    assert.strictEqual(found[0].line, 2);
    assert.match(found[0].message, /CLAUDE_PLUGIN_ROOT/);
  });
}

for (const [name, line] of JS_REJECTS) {
  test(`rejects js ${name}`, () => {
    const found = violations(JS, `'use strict';\n${line}\n`);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].line, 2);
  });
}

test('rejects in other scoped locations', () => {
  const line = 'root="${CLAUDE_PLUGIN_ROOT}"\n';
  for (const file of [
    'scripts/hooks/_lib/plugin-root.sh',
    'modules/core/hooks/a.sh',
    'scripts/release/x.sh',
    'skills/foo/scripts/run.sh',
    'scripts/top-level.sh',
    'scripts/setup/install.sh',
  ]) {
    assert.strictEqual(violations(file, line).length, 1, file);
  }
  assert.strictEqual(violations('scripts/lib/package-root.js', 'x = process.env.CLAUDE_PLUGIN_ROOT;\n').length, 1);
});

test('allows shell and js comments', () => {
  assert.deepStrictEqual(violations(SH, '# uses ${CLAUDE_PLUGIN_ROOT} historically\n   # $CLAUDE_PLUGIN_ROOT\n'), []);
  assert.deepStrictEqual(violations(JS, '// process.env.CLAUDE_PLUGIN_ROOT is banned\n  // CLAUDE_PLUGIN_ROOT: x\n'), []);
  assert.deepStrictEqual(violations(JS, '/*\n * process.env.CLAUDE_PLUGIN_ROOT\n */\nconst a = 1;\n/* env.CLAUDE_PLUGIN_ROOT */\n'), []);
});

test('flags code after a closed block comment', () => {
  assert.strictEqual(violations(JS, '/* c */ const r = process.env.CLAUDE_PLUGIN_ROOT;\n').length, 1);
});

test('allows unrelated variables', () => {
  assert.deepStrictEqual(violations(SH, 'root="${DHPK_INSTALLER_ROOT}"\nx=$CLAUDE_PLUGIN_ROOTS_OTHER\n'), []);
  assert.deepStrictEqual(violations(JS, 'const r = process.env.DHPK_INSTALLER_ROOT;\n'), []);
});

test('does not scan markdown, tests, generated, or out-of-scope paths', () => {
  const bad = 'root="${CLAUDE_PLUGIN_ROOT}"\n';
  for (const file of [
    'docs/adr/0038.md',
    'scripts/hooks/README.md',
    'tests/hook.sh',
    'scripts/hooks/tests/x.sh',
    'dist/claude-marketplace/package/scripts/hooks/a.sh',
    'commands/foo.sh',
    'docs/tool.sh',
  ]) {
    assert.strictEqual(isScanned(file), false, file);
    assert.deepStrictEqual(violations(file, bad), [], file);
  }
});

test('exempts only explicit files, each with a reason', () => {
  const expected = [
    'scripts/lib/cursor-harness-adapt.js',
    'scripts/lib/marketplace-skill-content.js',
    'scripts/lib/native-agent-support.js',
    'scripts/validate/test-hooks.sh',
  ];
  assert.deepStrictEqual(Object.keys(EXEMPTIONS).sort(), expected);
  for (const reason of Object.values(EXEMPTIONS)) assert.ok(reason.length > 10);
  for (const file of expected) {
    assert.deepStrictEqual(violations(file, 'x = process.env.CLAUDE_PLUGIN_ROOT;\nroot="${CLAUDE_PLUGIN_ROOT}"\n'), []);
  }
});

test('resolvers are never exempt', () => {
  assert.ok(!('scripts/hooks/_lib/plugin-root.sh' in EXEMPTIONS));
  assert.ok(!('scripts/lib/package-root.js' in EXEMPTIONS));
});

test('reports every violation with its line number', () => {
  const found = violations(SH, 'a=1\nb="$CLAUDE_PLUGIN_ROOT"\nc=2\nd="${CLAUDE_PLUGIN_ROOT:-x}"\n');
  assert.deepStrictEqual(found.map((v) => v.line), [2, 4]);
});

const HEREDOC_BODY = 'echo "${CLAUDE_PLUGIN_ROOT}/x"';

for (const open of ["cat > f <<'EOF'", 'cat > f <<"EOF"', 'cat > f <<\\EOF', "cat > f <<-'EOF'", 'cat > f <<-"EOF"', "cat > f << 'EOF'"]) {
  test(`skips quoted heredoc body: ${open}`, () => {
    assert.deepStrictEqual(violations(SH, `${open}\n${HEREDOC_BODY}\nEOF\n`), []);
  });
}

test('skips tab-indented closing tag for <<- heredoc', () => {
  assert.deepStrictEqual(violations(SH, `cat <<-'EOF'\n\t${HEREDOC_BODY}\n\tEOF\n`), []);
});

test('scans code after a quoted heredoc closes', () => {
  const found = violations(SH, `cat <<'EOF'\n${HEREDOC_BODY}\nEOF\nroot="$CLAUDE_PLUGIN_ROOT"\n`);
  assert.deepStrictEqual(found.map((v) => v.line), [4]);
});

test('still scans unquoted heredoc bodies', () => {
  assert.strictEqual(violations(SH, `cat <<EOF\n${HEREDOC_BODY}\nEOF\n`).length, 1);
  assert.strictEqual(violations(SH, `cat <<-EOF\n${HEREDOC_BODY}\nEOF\n`).length, 1);
});

test('does not treat a mismatched tag as the heredoc end', () => {
  assert.deepStrictEqual(violations(SH, `cat <<'EOF'\nEOFX\n${HEREDOC_BODY}\nEOF\n`), []);
});

for (const here of ["grep x <<<'abc'", 'grep x <<<"abc"']) {
  test(`here-string is not a heredoc: ${here}`, () => {
    const found = violations(SH, `${here}\necho "$CLAUDE_PLUGIN_ROOT"\n`);
    assert.deepStrictEqual(found.map((v) => v.line), [2]);
  });
}

for (const line of [
  'const { CLAUDE_PLUGIN_ROOT } = process.env;',
  'const { CLAUDE_PLUGIN_ROOT } = env;',
  'const { A, CLAUDE_PLUGIN_ROOT } = process.env;',
  'const { CLAUDE_PLUGIN_ROOT, B } = process.env;',
  'const { A, CLAUDE_PLUGIN_ROOT: root, B } = process.env;',
  'const { CLAUDE_PLUGIN_ROOT = "x" } = process.env;',
]) {
  test(`rejects js destructuring: ${line}`, () => {
    const found = violations(JS, `'use strict';\n${line}\n`);
    assert.ok(found.length >= 1, line);
    assert.strictEqual(found[0].line, 2);
  });
}

test('destructuring of unrelated or non-env names is allowed', () => {
  assert.deepStrictEqual(violations(JS, 'const { HOME, DHPK_INSTALLER_ROOT } = process.env;\n'), []);
});

test('scans every tracked runtime dir, including formerly out-of-scope ones', () => {
  const bad = 'root="${CLAUDE_PLUGIN_ROOT}"\n';
  for (const file of [
    'scripts/ci/other.js',
    'scripts/ci/run.sh',
    'scripts/validate/helper.sh',
    'scripts/sub/deep/x.sh',
    'bin/dhpk',
    'modules/core/scripts/x.sh',
    'modules/core/lib/x.js',
    'skills/foo/scripts/lib/x.sh',
  ]) {
    const source = file === 'bin/dhpk' ? '#!/usr/bin/env bash\n' + bad : bad;
    assert.strictEqual(violations(file, file.endsWith('.js') ? 'x = process.env.CLAUDE_PLUGIN_ROOT;\n' : source).length, 1, file);
  }
});

test('exemptions are file-specific, not directory-wide', () => {
  const bad = 'root="${CLAUDE_PLUGIN_ROOT}"\n';
  for (const file of Object.keys(EXEMPTIONS)) {
    assert.deepStrictEqual(violations(file, bad), [], file);
    assert.strictEqual(violations(file + '.sibling.sh', bad).length, 1, file);
    const dir = file.slice(0, file.lastIndexOf('/'));
    assert.strictEqual(violations(dir + '/zz-neighbor.sh', bad).length, 1, file);
  }
});

const FENCE = '```';
const DOC_READ = 'bash "${CLAUDE_PLUGIN_ROOT}/skills/x/scripts/run.sh"';

function docViolations(file, source) {
  return checkDocs([{ path: file, source }]);
}

function fenced(lang, line) {
  return [`${FENCE}${lang}`, line, FENCE, ''].join('\n');
}

for (const lang of ['bash', 'sh', 'shell', 'zsh']) {
  test(`rejects the variable in a maintainer doc ${lang} block`, () => {
    const found = docViolations('RELEASE.md', `text\n${fenced(lang, DOC_READ)}`);
    assert.deepStrictEqual(found.map(({ file, line }) => ({ file, line })), [{ file: 'RELEASE.md', line: 3 }]);
    assert.match(found[0].message, /unset in a maintainer shell/);
  });
}

test('rejects an indented maintainer doc block and a bare read', () => {
  const source = ['1. step', '', `   ${FENCE}bash`, '   cd "$CLAUDE_PLUGIN_ROOT"', `   ${FENCE}`, ''].join('\n');
  assert.deepStrictEqual(docViolations('docs/agent-guidance/x.md', source).map((v) => v.line), [4]);
});

test('allows the variable in prose, in other blocks, and after a fence closes', () => {
  const source = [DOC_READ, fenced('json', DOC_READ), fenced('', DOC_READ), fenced('bash', 'ls'), DOC_READ].join('\n');
  assert.deepStrictEqual(docViolations('RELEASE.md', source), []);
});

test('checks maintainer docs only', () => {
  const source = fenced('bash', DOC_READ);
  for (const file of ['AGENTS.md', 'RELEASE.md', 'RELEASE.zh-TW.md', 'docs/agent-guidance/x.md']) {
    assert.strictEqual(docViolations(file, source).length, 1, file);
  }
  for (const file of ['README.md', 'docs/platform-installation.md', 'skills/x/SKILL.md', 'dist/a/RELEASE.md']) {
    assert.deepStrictEqual(docViolations(file, source), [], file);
  }
});

test('the checkout passes, including its maintainer docs', () => {
  assert.deepStrictEqual(main().errors, []);
});

// --- distribution ---

// Coverage for scripts/ci/validate-distribution.js's reconciliation layer
// (task 1.4): reconcileDistribution() checks module-catalog membership,
// codex/skills/ mirror presence, and agents/openai.yaml presence for any
// skill declaring a Codex surface. Complements
// distribution-inventory-validate.test.js, which covers the structural
// checks (missing/invalid/duplicate/deprecated-leak).

function baseInventory() {
  return {
    skills: [
      { id: 'tdd', path: 'skills/tdd-workflow', lifecycle: 'promoted', surfaces: ['claude-core', 'codex-sync'] },
    ],
    modules: [
      { id: 'vue-2', path: 'modules/vue-2', lifecycle: 'optional', surfaces: ['claude-module'] },
    ],
  };
}

test('passes when every module is catalog-selectable and every codex surface is backed', () => {
  const result = reconcileDistribution({
    inventory: baseInventory(),
    codexMirrorNames: ['tdd'],
    moduleCatalogIds: ['vue-2'],
    hasOpenaiMetadata: () => true,
  });
  assert.deepStrictEqual(result.errors, []);
});

test('fails when an optional module has no module-catalog entry', () => {
  const result = reconcileDistribution({
    inventory: baseInventory(),
    codexMirrorNames: ['tdd'],
    moduleCatalogIds: [],
    hasOpenaiMetadata: () => true,
  });
  assert.ok(result.errors.some((e) => /vue-2/.test(e) && /catalog/i.test(e)), result.errors.join('\n'));
});

test('fails when a codex-sync skill has no codex/skills/ mirror', () => {
  const result = reconcileDistribution({
    inventory: baseInventory(),
    codexMirrorNames: [],
    moduleCatalogIds: ['vue-2'],
    hasOpenaiMetadata: () => true,
  });
  assert.ok(result.errors.some((e) => /tdd/.test(e) && /mirror/i.test(e)), result.errors.join('\n'));
});

test('fails when a codex-sync skill has no agents/openai.yaml', () => {
  const result = reconcileDistribution({
    inventory: baseInventory(),
    codexMirrorNames: ['tdd'],
    moduleCatalogIds: ['vue-2'],
    hasOpenaiMetadata: () => false,
  });
  assert.ok(result.errors.some((e) => /tdd/.test(e) && /openai\.yaml/i.test(e)), result.errors.join('\n'));
});

test('a skill with no codex surface never triggers codex reconciliation errors', () => {
  const inv = {
    skills: [{ id: 'harness-govern', path: 'skills/harness-govern', lifecycle: 'promoted', surfaces: ['claude-core'] }],
    modules: [],
  };
  const result = reconcileDistribution({
    inventory: inv,
    codexMirrorNames: [],
    moduleCatalogIds: [],
    hasOpenaiMetadata: () => false,
  });
  assert.deepStrictEqual(result.errors, []);
});

test('Claude verification returns plan-bound PASS evidence and isolates root drift', () => {
  const inventory = {
    schema: 'dhpk.distribution-inventory.v1',
    skills: [{ id: 'core', path: 'skills/dhpk-core', lifecycle: 'promoted', surfaces: ['claude-core'] }],
    modules: [],
  };
  const passing = verifyClaudeProjection({ inventory, pluginSkills: ['./skills/'] });
  assert.strictEqual(passing.ok, true, passing.evidence && passing.evidence.diagnostics.join('\n'));
  assert.strictEqual(passing.evidence.verdict, 'PASS');
  assert.strictEqual(passing.evidence.planFingerprint, passing.plan.planFingerprint);
  const failing = verifyClaudeProjection({ inventory, pluginSkills: ['./unexpected/'] });
  assert.strictEqual(failing.ok, false);
  assert.strictEqual(failing.evidence.verdict, 'FAIL');
  assert.ok(failing.evidence.diagnostics.some((message) => /unexpected/.test(message)));
});

test('reconcileDistribution fails when Directory Plugin ships a skill absent from main marketplace selection', () => {
  const result = reconcileDistribution({
    inventory: { skills: [], modules: [] },
    directoryPluginSkillNames: ['tdd-workflow', 'extra-skill'],
    directoryPluginAgentNames: ['code-reviewer'],
    mainMarketplaceSkillNames: ['tdd-workflow'],
    mainMarketplaceAgentNames: ['code-reviewer'],
  });
  assert.ok(result.errors.some((e) => /Directory Plugin/i.test(e) && /extra-skill/.test(e)), result.errors.join('\n'));
});

test('reconcileDistribution fails when Directory Plugin ships an agent absent from main marketplace or omitted capability', () => {
  const { OMITTED_AGENTS } = require('../scripts/lib/claude-directory-reduction');
  const omittedSkillFixture = ['flow-guide'];
  const extraAgent = reconcileDistribution({
    inventory: { skills: [], modules: [] },
    directoryPluginSkillNames: ['tdd-workflow'],
    directoryPluginAgentNames: ['extra-agent'],
    mainMarketplaceSkillNames: ['tdd-workflow'],
    mainMarketplaceAgentNames: ['code-reviewer'],
    omittedSkillNames: omittedSkillFixture,
    omittedAgentNames: OMITTED_AGENTS,
  });
  assert.ok(extraAgent.errors.some((e) => /Directory Plugin/i.test(e) && /extra-agent/.test(e)), extraAgent.errors.join('\n'));

  const omittedSkill = reconcileDistribution({
    inventory: { skills: [], modules: [] },
    directoryPluginSkillNames: ['flow-guide'],
    directoryPluginAgentNames: [],
    mainMarketplaceSkillNames: ['flow-guide', 'tdd-workflow'],
    mainMarketplaceAgentNames: [],
    omittedSkillNames: omittedSkillFixture,
    omittedAgentNames: OMITTED_AGENTS,
  });
  assert.ok(omittedSkill.errors.some((e) => /Directory Plugin/i.test(e) && /flow-guide/.test(e)), omittedSkill.errors.join('\n'));

  const valid = reconcileDistribution({
    inventory: { skills: [], modules: [] },
    directoryPluginSkillNames: ['tdd-workflow'],
    directoryPluginAgentNames: ['code-reviewer'],
    mainMarketplaceSkillNames: ['tdd-workflow', 'flow-guide'],
    mainMarketplaceAgentNames: ['code-reviewer', 'codex-worker'],
    omittedSkillNames: omittedSkillFixture,
    omittedAgentNames: OMITTED_AGENTS,
  });
  assert.deepStrictEqual(valid.errors, []);
});

run('validate-harness');
