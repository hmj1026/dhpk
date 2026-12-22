'use strict';

// Regression guard for a historical Release failure (v0.3.1: "Validation
// errors: agents: Invalid input"). These tests exercise validator behavior
// through temporary repositories and verify both agents projection receipt
// boundaries without duplicating the frontmatter parser's focused unit contracts.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { INVENTORY_EXEMPTIONS, collectTrapSheetErrors } = require('../scripts/ci/_lib/trap-sheet-check');
const { EXTENSION, buildClaudeExtension } = require('../scripts/build/claude-extension');
const { parseFrontmatter } = require('../scripts/lib/agent-frontmatter');
const { collectVerdictPlacementErrors } = require('../scripts/ci/validate-agents');
const ROOT = path.join(__dirname, '..');
const VALIDATOR = path.join(ROOT, 'scripts', 'ci', 'validate-agents.js');

function makeTempRepo({ includeTraps = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-agents-'));
  const directories = includeTraps
    ? ['agents', 'agent-traps', 'codex', 'manifests', 'modules']
    : ['agents', 'codex', 'manifests', 'modules'];
  for (const directory of directories) {
    fs.cpSync(path.join(ROOT, directory), path.join(tmp, directory), { recursive: true });
  }
  fs.mkdirSync(path.join(tmp, 'scripts', 'lib'), { recursive: true });
  for (const file of ['gen-codex-agents.js', path.join('lib', 'codex-role-neighbors.js')]) {
    fs.copyFileSync(path.join(ROOT, 'scripts', file), path.join(tmp, 'scripts', file));
  }
  return tmp;
}

function writeAgent(tmp, content) {
  fs.writeFileSync(path.join(tmp, 'agents', 'architect.md'), content);
}

function runValidator(tmp, extraArgs = []) {
  const result = spawnSync(process.execPath, [VALIDATOR, '--root', tmp, ...extraArgs], {
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
}

function agentFrontmatter(fields, body = 'body') {
  return [
    '---',
    'name: architect',
    'description: architecture guidance',
    'model: fable',
    'tools: Read',
    ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`),
    '---',
    body,
    '',
  ].join('\n');
}

test('a verdict line with an explicit first-line placement passes', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}, [
      'The Verdict line must be the first line of the reply.',
      '',
      '```text',
      'Verdict: PASS | WARNING | FAIL',
      '```',
    ].join('\n')));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a verdict line without a first-line placement fails and names the agent', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}, [
      'Return a concise review.',
      '',
      '```text',
      'Verdict: PASS | WARNING | FAIL',
      '```',
    ].join('\n')));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /agents\/architect\.md.*Verdict.*first line/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a placement phrase inside a fenced example does not satisfy the rule', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}, [
      '```markdown',
      'The Verdict line must be the first line of the reply.',
      'Verdict: PASS | WARNING | FAIL',
      '```',
    ].join('\n')));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /agents\/architect\.md.*Verdict.*first line/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an injected verdict-placement exemption skips that agent', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}, '```text\nVerdict: PASS\n```'));
    assert.deepStrictEqual(
      collectVerdictPlacementErrors(tmp, { exemptions: { architect: 'fixture exemption' } }),
      [],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an agent without a verdict line is not subject to placement validation', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}, 'No verdict is required for this role.'));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verdict placement validation includes module agents', () => {
  const tmp = makeTempRepo();
  try {
    const moduleAgent = path.join(tmp, 'modules', 'library-author', 'agents', 'polyfill-reviewer.md');
    fs.writeFileSync(moduleAgent, agentFrontmatter({}, '```text\nVerdict: PASS\n```'));
    const errors = collectVerdictPlacementErrors(tmp);
    assert.ok(errors.some((error) => error.includes('modules/library-author/agents/polyfill-reviewer.md')),
      errors.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agent frontmatter with an embedded --- delimiter fails the validator', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, [
      '---',
      'name: architect',
      'description: >-',
      '  files carrying a `---` frontmatter block',
      'model: fable',
      'tools: Read',
      'effort: low',
      '---',
      'body',
      '',
    ].join('\n'));
    const result = runValidator(tmp);
    assert.notStrictEqual(result.status, 0, result.out);
    assert.match(result.out, /architect\.md.*line 4.*embedded/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fable model passes through the agent validator', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({ effort: 'medium', maxTurns: 1 }));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
    assert.doesNotMatch(result.out, /invalid model 'fable'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inherit is an accepted official model alias', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}));
    fs.writeFileSync(path.join(tmp, 'agents', 'architect.md'), [
      '---',
      'name: architect',
      'description: architecture guidance',
      'model: inherit',
      'tools: Read',
      'effort: low',
      'maxTurns: 1',
      '---',
      'body',
      '',
    ].join('\n'));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
    assert.doesNotMatch(result.out, /invalid model 'inherit'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('name that does not match the agent basename fails', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, [
      '---',
      'name: not-architect',
      'description: architecture guidance',
      'model: fable',
      'tools: Read',
      '---',
      'body',
      '',
    ].join('\n'));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /architect\.md — name 'not-architect' does not match basename 'architect'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing tools fails as local policy', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, [
      '---',
      'name: architect',
      'description: architecture guidance',
      'model: fable',
      '---',
      'body',
      '',
    ].join('\n'));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /architect\.md — missing\/empty 'tools'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the validator covers root and module agents', () => {
  const result = spawnSync(process.execPath, [VALIDATOR], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, `${result.stdout || ''}${result.stderr || ''}`);
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/distribution-inventory.json'), 'utf8'));
  const rootAgents = fs.readdirSync(path.join(ROOT, 'agents')).filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
    .map((name) => name.slice(0, -3)).sort();
  assert.deepStrictEqual(rootAgents, [...inventory.agent_roster].sort());
  const moduleAgents = inventory.modules.flatMap((entry) => {
    const directory = path.join(ROOT, entry.path, 'agents');
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith('.md') && name !== 'INDEX.md')
      .map((name) => `${entry.path}/agents/${name}`) : [];
  });
  assert.deepStrictEqual(moduleAgents.sort(), ['modules/library-author/agents/polyfill-reviewer.md']);
  assert.ok(!inventory.agent_roster.includes('codex-bridge'), 'standalone bridge stays retired');
  assert.match(`${result.stdout || ''}${result.stderr || ''}`, new RegExp(`${inventory.agent_roster.length + moduleAgents.length} agent files`));
});

test('INDEX.md is skipped even without tools or a matching name', () => {
  const tmp = makeTempRepo();
  try {
    fs.writeFileSync(path.join(tmp, 'agents', 'INDEX.md'), [
      '---',
      'name: not-index',
      'description: roster',
      '---',
      'body',
      '',
    ].join('\n'));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
    assert.doesNotMatch(result.out, /INDEX\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('official effort values pass in a validator fixture', () => {
  const tmp = makeTempRepo();
  try {
    for (const effort of ['xhigh', 'max']) {
      writeAgent(tmp, agentFrontmatter({ effort, maxTurns: 1 }));
      const result = runValidator(tmp);
      assert.strictEqual(result.status, 0, result.out);
      assert.doesNotMatch(result.out, /invalid effort/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unofficial effort values fail in a validator fixture', () => {
  const tmp = makeTempRepo();
  try {
    for (const effort of ['ultra', 'extreme']) {
      writeAgent(tmp, agentFrontmatter({ effort, maxTurns: 1 }));
      const result = runValidator(tmp);
      assert.strictEqual(result.status, 1, result.out);
      assert.match(result.out, new RegExp(`architect\\.md — invalid effort '${effort}'`));
      const strictResult = runValidator(tmp, ['--strict']);
      assert.strictEqual(strictResult.status, 1, strictResult.out);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('zero, negative, and non-numeric maxTurns fail in a validator fixture', () => {
  const tmp = makeTempRepo();
  try {
    for (const maxTurns of ['0', '-1', 'not-a-number']) {
      writeAgent(tmp, agentFrontmatter({ effort: 'medium', maxTurns }));
      const result = runValidator(tmp);
      assert.strictEqual(result.status, 1, result.out);
      assert.match(result.out, /architect\.md — invalid maxTurns/);
      const strictResult = runValidator(tmp, ['--strict']);
      assert.strictEqual(strictResult.status, 1, strictResult.out);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing optional fields remain non-fatal on the default run', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({}));
    const before = fs.readFileSync(path.join(tmp, 'agents', 'architect.md'), 'utf8');
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
    assert.doesNotMatch(result.out, /missing 'maxTurns'/);
    const strictResult = runValidator(tmp, ['--strict']);
    assert.strictEqual(strictResult.status, 0, strictResult.out);
    assert.doesNotMatch(strictResult.out, /missing 'maxTurns'/);
    assert.strictEqual(
      fs.readFileSync(path.join(tmp, 'agents', 'architect.md'), 'utf8'),
      before,
      'validator must not rewrite agent files',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin-ignored agent frontmatter keys fail the validator', () => {
  const tmp = makeTempRepo();
  try {
    for (const [key, value] of [['hooks', 'none'], ['mcpServers', 'none'], ['permissionMode', 'default']]) {
      writeAgent(tmp, agentFrontmatter({ effort: 'medium', [key]: value }));
      const result = runValidator(tmp);
      assert.strictEqual(result.status, 1, result.out);
      assert.match(result.out, new RegExp(`architect\\.md — frontmatter key '${key}' is ignored on plugin-shipped agents`));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('explicitly empty optional fields fail only in strict mode', () => {
  const tmp = makeTempRepo();
  try {
    writeAgent(tmp, agentFrontmatter({ effort: "''", maxTurns: 1 }));
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 0, result.out);
    assert.match(result.out, /missing\/empty 'effort'/);
    const strictResult = runValidator(tmp, ['--strict']);
    assert.strictEqual(strictResult.status, 1, strictResult.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability passes on a real repository copy with agent-traps', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 0, result.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability passes when agent-traps directory is absent', () => {
  const tmp = makeTempRepo({ includeTraps: false });
  try {
    assert.strictEqual(fs.existsSync(path.join(tmp, 'agent-traps')), false);
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 0, result.out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability fails when the yii-1.1 row is deleted from the loader map', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const loaderPath = path.join(tmp, 'agent-traps', '_common', 'trap-sheet-loader.md');
    const updated = fs.readFileSync(loaderPath, 'utf8')
      .split('\n')
      .filter((line) => !line.includes('yii-1.1'))
      .join('\n');
    fs.writeFileSync(loaderPath, updated);
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /yii-1\.1.*yii/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability fails for an unknown module id in the loader map', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const loaderPath = path.join(tmp, 'agent-traps', '_common', 'trap-sheet-loader.md');
    fs.appendFileSync(loaderPath, '\n| `nonexistent-mod` | `php` |\n');
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /unknown module id 'nonexistent-mod'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability fails for a sheet id with no matching file', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const loaderPath = path.join(tmp, 'agent-traps', '_common', 'trap-sheet-loader.md');
    fs.appendFileSync(loaderPath, '\n| `js` | `no-such-sheet` |\n');
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /sheet id 'no-such-sheet'.*has no agent-traps\/\*\/no-such-sheet\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability fails when a role directory has no calling agent file', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const ghostDir = path.join(tmp, 'agent-traps', 'ghost-role');
    fs.mkdirSync(ghostDir, { recursive: true });
    fs.writeFileSync(path.join(ghostDir, 'php.md'), '# Ghost\n');
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /agent-traps\/ghost-role\/.*missing calling agent file agents\/ghost-role\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability fails for a sheet with an unmapped stem and no direct path mention', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    fs.writeFileSync(path.join(tmp, 'agent-traps', 'architect', 'cobol.md'), '# COBOL\n');
    const result = runValidator(tmp, ['--strict']);
    assert.strictEqual(result.status, 1, result.out);
    assert.match(result.out, /agent-traps\/architect\/cobol\.md.*unreachable trap sheet/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability enforces inventory exemptions and flags missing or stale exemptions', () => {
  assert.deepStrictEqual(
    Object.keys(INVENTORY_EXEMPTIONS).sort(),
    ['performance-analyzer', 'silent-failure-hunter'],
  );
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const reduced = { 'silent-failure-hunter': INVENTORY_EXEMPTIONS['silent-failure-hunter'] };
    const missingErrors = collectTrapSheetErrors(tmp, { exemptions: reduced });
    assert.ok(
      missingErrors.some((msg) => msg.includes('agent-traps/performance-analyzer/yii.md')),
      `expected missing-exemption error for performance-analyzer/yii.md, got: ${missingErrors.join('\n')}`,
    );

    const invPath = path.join(tmp, 'manifests', 'distribution-inventory.json');
    const inv = JSON.parse(fs.readFileSync(invPath, 'utf8'));
    inv.supporting_assets.push({
      id: 'codex-supporting-agent-traps-performance-analyzer-yii-md',
      source: 'agent-traps/performance-analyzer/yii.md',
      destination: 'dhpk/agent-traps/performance-analyzer/yii.md',
    });
    fs.writeFileSync(invPath, JSON.stringify(inv, null, 2));
    const staleErrors = collectTrapSheetErrors(tmp);
    assert.ok(
      staleErrors.some((msg) => msg.includes('performance-analyzer') && msg.includes('remove stale exemption')),
      `expected stale-exemption error, got: ${staleErrors.join('\n')}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trap-sheet reachability rejects malformed map rows, missing loader, and invalid manifest JSON', () => {
  const tmp = makeTempRepo({ includeTraps: true });
  try {
    const loaderPath = path.join(tmp, 'agent-traps', '_common', 'trap-sheet-loader.md');
    fs.appendFileSync(loaderPath, '\n| `js` |\n| `vue-2` | |\n');
    let errors = collectTrapSheetErrors(tmp);
    assert.ok(errors.some((msg) => msg.includes('expected 2 cells')), errors.join('\n'));
    assert.ok(errors.some((msg) => msg.includes('empty sheet ids')), errors.join('\n'));

    fs.rmSync(loaderPath);
    errors = collectTrapSheetErrors(tmp);
    assert.ok(errors.some((msg) => msg.includes('agent-traps/_common/trap-sheet-loader.md')), errors.join('\n'));

    fs.writeFileSync(path.join(tmp, 'manifests', 'module-catalog.json'), '{not-json');
    errors = collectTrapSheetErrors(tmp);
    assert.ok(errors.some((msg) => msg.includes('manifests/module-catalog.json') && msg.includes('invalid JSON')), errors.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


// Consolidated from tests/validate-agents-skills.test.js; test registrations remain isolated in this lexical block.
{
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');
  const GENERATOR = path.join(ROOT, 'scripts', 'ci', 'gen-agents-skills.js');
  const VALIDATOR = path.join(ROOT, 'scripts', 'ci', 'validate-agents-skills.js');

  const { selectPortableSkills } = require('../scripts/lib/agent-plugin-package');

  function expectedAgentPluginSkillIds() {
    const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
    return selectPortableSkills(inventory, 'agent-plugin').map((skill) => skill.id).sort();
  }

  function assertSelectedSkillCount(output, selectedIds) {
    assert.match(output, new RegExp(`PASS \\[agents-skills\\]: ${selectedIds.length} selected skills; runtime=NOT_RUN`));
  }

test('validate-agents-skills CLI reports structural PASS and runtime boundary', () => {
  const scratch = fs.mkdtempSync(path.join(ROOT, '.dhpk-test-scratch-agents-skills-validate-'));
  const outDir = path.join(scratch, 'skills');
  try {
      const generated = spawnSync(process.execPath, [GENERATOR, '--repo-root', ROOT, '--out-dir', outDir], {
        cwd: ROOT,
        encoding: 'utf8',
    });
      assert.strictEqual(
        generated.status,
        0,
        `${generated.stdout || ''}${generated.stderr || ''} outDir=${outDir} entries=${fs.readdirSync(outDir).join(',')}`,
      );
    const selectedIds = expectedAgentPluginSkillIds();
    const result = spawnSync(process.execPath, [VALIDATOR, '--repo-root', ROOT, '--out-dir', outDir], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assertSelectedSkillCount(result.stdout, selectedIds);

    const receiptPath = path.join(outDir, '.dhpk-projection.json');
    assert.ok(fs.existsSync(receiptPath), 'generator must write the projection receipt');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.deepStrictEqual(receipt.selectedIds, selectedIds,
      'receipt selection must match the current Agent Plugin inventory');
    fs.rmSync(receiptPath);
    const missingReceipt = spawnSync(process.execPath, [VALIDATOR, '--repo-root', ROOT, '--out-dir', outDir], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const missingReceiptOutput = `${missingReceipt.stdout || ''}${missingReceipt.stderr || ''}`;
    assert.strictEqual(missingReceipt.status, 1, missingReceiptOutput);
    assert.match(missingReceiptOutput, /projection receipt is missing/);

    fs.rmSync(scratch, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const regenerated = spawnSync(process.execPath, [GENERATOR, '--repo-root', ROOT, '--out-dir', outDir], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(regenerated.status, 0, regenerated.stderr);
    const restored = spawnSync(process.execPath, [VALIDATOR, '--repo-root', ROOT, '--out-dir', outDir], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(restored.status, 0, restored.stderr);
    assertSelectedSkillCount(restored.stdout, selectedIds);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  });

  test('validate-agents-skills CLI validates an external project receipt', () => {
    const projectRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dhpk-agents-skills-cli-validate-project-'));
    try {
      const generated = spawnSync(process.execPath, [
        GENERATOR,
        '--source-root', ROOT,
        '--project-root', projectRoot,
        '--profile', 'portable-core',
        '--claude-plugin-state', 'inactive',
        '--host', 'claude',
        '--host', 'codex',
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(generated.status, 0, generated.stderr);
    const receiptPath = path.join(projectRoot, '.agents', '.dhpk-installed.json');
    const result = spawnSync(process.execPath, [
        VALIDATOR,
        '--repo-root', ROOT,
        '--source-root', ROOT,
        '--project-root', projectRoot,
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(receiptPath), 'generator must write the external project receipt');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assertSelectedSkillCount(result.stdout, receipt.selectedIds);

    fs.rmSync(receiptPath);
    const missingReceipt = spawnSync(process.execPath, [
      VALIDATOR,
      '--repo-root', ROOT,
      '--source-root', ROOT,
      '--project-root', projectRoot,
    ], { cwd: ROOT, encoding: 'utf8' });
    const missingReceiptOutput = `${missingReceipt.stdout || ''}${missingReceipt.stderr || ''}`;
    assert.strictEqual(missingReceipt.status, 1, missingReceiptOutput);
    assert.match(missingReceiptOutput, /project projection receipt is missing|no lifecycle receipt/);

    for (const directory of ['.agents', '.claude', '.codex']) {
      fs.rmSync(path.join(projectRoot, directory), { recursive: true, force: true });
    }
    const regenerated = spawnSync(process.execPath, [
      GENERATOR,
      '--source-root', ROOT,
      '--project-root', projectRoot,
      '--profile', 'portable-core',
      '--claude-plugin-state', 'inactive',
      '--host', 'claude',
      '--host', 'codex',
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(regenerated.status, 0, regenerated.stderr);
    const restored = spawnSync(process.execPath, [
      VALIDATOR,
      '--repo-root', ROOT,
      '--source-root', ROOT,
      '--project-root', projectRoot,
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(restored.status, 0, restored.stderr);
    const restoredReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assertSelectedSkillCount(restored.stdout, restoredReceipt.selectedIds);
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
  });
}

test('docs-lookup allows Context7 under every supported installation', () => {
  const agent = buildClaudeExtension({ root: ROOT, version: '1.0.0' }).get(`${EXTENSION}/agents/docs-lookup.md`);
  const tools = parseFrontmatter(agent.content).values.tools.split(', ');
  for (const server of ['context7', 'claude_ai_Context7', 'plugin_context7_context7']) {
    for (const tool of ['resolve-library-id', 'query-docs']) {
      assert.ok(tools.includes(`mcp__${server}__${tool}`), `${server} ${tool}`);
    }
  }
});

run('validate-agents-behavior');
