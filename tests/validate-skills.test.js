'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

// --- skills ---

// Behavioral guard for scripts/ci/validate-skills.js: skill discovery and
// machine-readable metadata findings.

const ROOT = path.join(__dirname, '..');
const LIST = 'scripts/ci/skill-size-allowlist.json';

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-skills-'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tmp, LIST), '{}');
  return tmp;
}

function writeSkill(tmp, name, content) {
  const dir = path.join(tmp, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
}

function runValidator(tmp, extraArgs = []) {
  const res = spawnSync(
    'node',
    [path.join(tmp, 'scripts', 'ci', 'validate-skills.js'), ...extraArgs],
    { encoding: 'utf8' }
  );
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

test('real repo skills/ pass validation', () => {
  const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'validate-skills.js')], {
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0, `expected real repo to pass, got:\n${res.stdout}${res.stderr}`);
});

test('no skills/ directory — exits 0 (skip)', () => {
  const tmp = makeTempRepo();
  try {
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0);
    assert.match(out, /skipping/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an empty SKILL.md fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'blank', '   \n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /empty file/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a skills/ subdir with no SKILL.md and no nested skill fails (orphan)', () => {
  const tmp = makeTempRepo();
  try {
    fs.mkdirSync(path.join(tmp, 'skills', 'orphan', 'notes'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'skills', 'orphan', 'notes', 'readme.md'), 'x\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /no SKILL\.md and no nested skills/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a category container with a nested skill passes (no orphan finding)', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, path.join('container', 'nested'), '---\nname: nested\n---\nbody\n');
    const { status } = runValidator(tmp);
    assert.strictEqual(status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SKILL.md frontmatter missing name warns but does not fail (non-strict)', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'noname', '---\ndescription: does a thing\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0);
    assert.match(out, /frontmatter missing 'name'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SKILL.md frontmatter missing name fails under --strict', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'noname', '---\ndescription: does a thing\n---\nbody\n');
    const { status } = runValidator(tmp, ['--strict']);
    assert.strictEqual(status, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a literal block-scalar description warns', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'blockscalar', '---\nname: blockscalar\ndescription: |\n  line one\n  line two\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0);
    assert.match(out, /description uses literal block scalar/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a well-formed skill passes with no findings', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'ok', '---\nname: ok\ndescription: does a thing\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
    assert.doesNotMatch(out, /WARN|ERROR/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unknown top-level frontmatter key fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'unknown-key', '---\nname: unknown-key\ndescription: does a thing\norigin: legacy\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unknown frontmatter key\(s\): origin/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('documented skill frontmatter fields are accepted', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'documented', [
      '---',
      'name: documented',
      'description: does a thing',
      'when_to_use: extra invocation context',
      'arguments: target',
      'user-invocable: true',
      'disallowed-tools: Bash',
      'effort: high',
      'background: false',
      'hooks: session',
      'paths: "**/*.js"',
      'shell: bash',
      '---',
      'body',
      '',
    ].join('\n'));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
    assert.doesNotMatch(out, /unknown frontmatter key/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a misspelled documented frontmatter key still fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'misspelled', '---\nname: misspelled\ndescription: does a thing\nwhen-to-use: extra\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unknown frontmatter key\(s\): when-to-use/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the agent tools key fails on a skill', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'agent-tools', '---\nname: agent-tools\ndescription: does a thing\ntools: Read\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unknown frontmatter key\(s\): tools/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('strict validation accepts a long skill without a size exception', () => {
  const tmp = makeTempRepo();
  try {
    const body = Array.from({ length: 251 }, () => 'body text').join('\n');
    writeSkill(tmp, 'long-content',
      `---\nname: long-content\ndescription: valid fixture\n---\n${body}\n`);
    const { status, out } = runValidator(tmp, ['--strict']);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nested metadata and graph errors fail the public validator', () => {
  for (const metadata of [
    'metadata.dhpk-next: none',
    'metadata:\n  dhpk-unknown: bad',
    'metadata:\n  dhpk-next:\n    PASS: missing\n    FAIL: none\n    BLOCKED: none\n    NOT_RUN: none\n    UNAVAILABLE: none',
  ]) {
    const tmp = makeTempRepo();
    try {
      writeSkill(tmp, 'source', `---\nname: source\n${metadata}\n---\n`);
      assert.strictEqual(runValidator(tmp).status, 1, metadata);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('first-wave skills must declare their next map when present', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'precommit', '---\nname: precommit\n---\n');
    const result = runValidator(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.out, /dhpk-next/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('directory identity keys use the shared nested metadata schema', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'fixture', '---\nname: fixture\ndescription: fixture\nmetadata:\n  dhpk-name-style: unprefixed\n  dhpk-capability-id: dhpk.skill.fixture\n---\n');
    const valid = runValidator(tmp);
    assert.strictEqual(valid.status, 0, valid.out);
    writeSkill(tmp, 'fixture', '---\nname: fixture\nmetadata:\n  dhpk-typo: value\n---\n');
    const invalid = runValidator(tmp);
    assert.strictEqual(invalid.status, 1);
    assert.match(invalid.out, /skills\/fixture\/SKILL\.md.*metadata\.dhpk-typo/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const key = 'skills/demo/SKILL.md';
const listed = bytes => ({ [key]: { bytes, reason: 'fixture' } });

for (const [label, size, list, expected] of [
  ['exact ceiling', 8192, {}],
  ['recorded size', 8193, listed(8193)],
  ['oversize', 8193, {}, '8193 bytes exceeds the 8192-byte ceiling'],
  ['growth', 8194, listed(8193), 'grew from 8193 to 8194 bytes'],
  ['shrink', 8193, listed(8194), 'lower bytes to 8193 in ' + LIST],
  ['obsolete', 8192, listed(8194), 'delete the entry'],
  ['missing skill', 1, { 'gone/SKILL.md': listed(8193)[key] }, 'gone/SKILL.md'],
  ['missing reason', 1, { [key]: { bytes: 1 } }, key + ' — invalid'],
  ['blank reason', 1, { [key]: { bytes: 1, reason: ' ' } }, key + ' — invalid'],
  ['zero', 1, listed(0), key + ' — invalid'],
  ['fraction', 1, listed(1.5), key + ' — invalid'],
  ['null entry', 1, { [key]: null }, key + ' — invalid'],
  ['absolute', 1, { '/outside': {} }, '/outside — invalid path'],
  ['traversal', 1, { '../outside': {} }, '../outside — invalid path'],
  ['array', 1, [], LIST],
  ['invalid JSON', 1, '{', LIST],
  ['missing list', 1, undefined, LIST],
]) {
  test('skill size: ' + label, () => {
    const tmp = makeTempRepo();
    try {
      writeSkill(tmp, 'demo', size === 1 ? 'x' : '測'.padEnd(size - 2, 'x'));
      if (list === undefined) fs.unlinkSync(path.join(tmp, LIST));
      else fs.writeFileSync(path.join(tmp, LIST), typeof list === 'string' ? list : JSON.stringify(list));
      const { status, out } = runValidator(tmp);
      assert.strictEqual(status, expected ? 1 : 0, out);
      if (expected) assert.ok(out.includes(expected), out);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test('size counts real files once and reports broken links', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'demo', 'x'.repeat(8193));
    fs.mkdirSync(path.join(tmp, 'modules/alias'), { recursive: true });
    fs.symlinkSync(path.join(tmp, key), path.join(tmp, 'modules/alias/SKILL.md'));
    fs.symlinkSync('missing', path.join(tmp, 'modules/broken'));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1, out);
    assert.strictEqual(out.split('exceeds the').length, 2, out);
    assert.ok(out.includes(key) && out.includes('modules/broken'), out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- openai metadata ---

const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-openai-metadata.js');
const { validateRepository, derivePhysicalSources, fingerprintDirectory } = require(SCRIPT);

function writeFixture({ metadata = true, physical = false, invalid = false, invocationClass = null, claudeDisabled = null, codexPolicy = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-openai-metadata-'));
  const skillDir = path.join(tmp, 'skills', 'demo-skill');
  const codexDir = path.join(tmp, 'codex', 'skills');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const claudeLine = claudeDisabled == null ? '' : `disable-model-invocation: ${claudeDisabled}\n`;
  const classBlock = invocationClass == null ? '' : `metadata:\n  dhpk-invocation-class: ${invocationClass}\n`;
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: demo-skill\ndescription: A fixture skill for metadata validation.\n${claudeLine}${classBlock}---\n\n# Demo\n\n## Output\n- Return a report with the verified result.\n`,
  );

  if (metadata) {
    const description = invalid ? 'too short' : 'A fixture metadata description for testing';
    const prompt = invalid
      ? 'Use $wrong-skill to test metadata.'
      : 'Use $demo-skill to test metadata validation.';
    const policyBlock = codexPolicy == null ? '' : `policy:\n  allow_implicit_invocation: ${codexPolicy}\n`;
    fs.mkdirSync(path.join(skillDir, 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'agents', 'openai.yaml'),
      `interface:\n  display_name: "Demo Skill"\n  short_description: "${description}"\n  default_prompt: "${prompt}"\n${policyBlock}`,
    );
  }

  if (physical) fs.cpSync(skillDir, path.join(codexDir, 'demo-skill'), { recursive: true });
  else fs.symlinkSync('../../skills/demo-skill', path.join(codexDir, 'demo-skill'));
  return tmp;
}

function runValidatorOpenaiMetadata(root) {
  const result = validateRepository(root);
  const output = result.errors.length > 0
    ? result.errors.join('\n')
    : `PASS [openai-metadata]: canonical=${result.canonical} metadata=${result.metadata} ` +
      `codex=${result.projection.entries} symlinks=${result.projection.symlinks} physical=${result.projection.physical}`;
  return {
    status: result.errors.length > 0 ? 1 : 0,
    output,
  };
}

test('canonical flow-drive openai.yaml names $flow-drive and forbids implicit invocation', () => {
  const yamlPath = path.join(ROOT, 'skills', 'flow-drive', 'agents', 'openai.yaml');
  assert.ok(fs.existsSync(yamlPath), 'skills/flow-drive/agents/openai.yaml must exist');
  const yaml = fs.readFileSync(yamlPath, 'utf8');
  assert.match(yaml, /allow_implicit_invocation:\s*false/);
  assert.match(yaml, /\$flow-drive/);
});

test('real repository passes the OpenAI metadata validator', () => {
  const result = runValidatorOpenaiMetadata(ROOT);
  assert.strictEqual(result.status, 0, result.output);
  assert.match(result.output, /PASS \[openai-metadata\]/);
});

test('missing canonical metadata fails with its package path', () => {
  const tmp = writeFixture({ metadata: false });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /missing agents\/openai\.yaml/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('invalid metadata fields fail validation', () => {
  const tmp = writeFixture({ invalid: true });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /short_description|default_prompt/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unauthorized physical Codex projection fails validation', () => {
  const tmp = writeFixture({ physical: true });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /unexpected physical Codex skill/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dangling Codex symlink fails validation', () => {
  const tmp = writeFixture();
  try {
    const projection = path.join(tmp, 'codex', 'skills', 'demo-skill');
    fs.unlinkSync(projection);
    fs.symlinkSync('../../skills/missing-skill', projection);
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /dangling Codex symlink/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('explicit-only in canonical/Claude but Codex permits implicit invocation fails parity', () => {
  const tmp = writeFixture({ invocationClass: 'explicit-only', claudeDisabled: 'true', codexPolicy: null });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /explicit-only but missing policy\.allow_implicit_invocation: false/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('explicit-only but Claude frontmatter lacks disable-model-invocation fails parity', () => {
  const tmp = writeFixture({ invocationClass: 'explicit-only', claudeDisabled: null, codexPolicy: 'false' });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /explicit-only but Claude frontmatter is missing disable-model-invocation: true/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('implicit-eligible skill retaining a stale Claude restriction fails parity', () => {
  const tmp = writeFixture({ invocationClass: 'implicit-eligible', claudeDisabled: 'true', codexPolicy: null });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /implicit-eligible but still carries disable-model-invocation: true \(stale restriction\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('implicit-eligible skill retaining a stale Codex policy block fails parity', () => {
  const tmp = writeFixture({ invocationClass: 'implicit-eligible', claudeDisabled: null, codexPolicy: 'false' });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /implicit-eligible but retains a policy: block \(stale restriction\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('matching explicit-only class across canonical/Claude/Codex passes parity', () => {
  const tmp = writeFixture({ invocationClass: 'explicit-only', claudeDisabled: 'true', codexPolicy: 'false' });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 0, result.output);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('matching implicit-eligible class with no restrictive flags anywhere passes parity', () => {
  const tmp = writeFixture({ invocationClass: 'implicit-eligible' });
  try {
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 0, result.output);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('physical mirror sources are derived from the distribution inventory', () => {
  const sources = derivePhysicalSources(ROOT);
  assert.deepStrictEqual(sources['legacy-code-characterization'], 'skills/legacy-characterization-tests');
  assert.deepStrictEqual(sources.yii1, 'skills/yii1');
  assert.deepStrictEqual(sources.php, 'skills/php');
  for (const predecessor of ['php56-yii-dev', 'php-pro', 'yii1-security-audit']) {
    assert.strictEqual(Object.hasOwn(sources, predecessor), false);
  }
});

test('physical mirror contract diagnostics name missing fields and fingerprints', () => {
  const tmp = writeFixture({ physical: true });
  try {
    fs.mkdirSync(path.join(tmp, 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'manifests', 'distribution-inventory.json'), JSON.stringify({
      skills: [{ id: 'demo-skill', path: 'skills/demo-skill', surfaces: ['codex-sync'] }],
    }));
    const mirrorMetadata = path.join(tmp, 'codex', 'skills', 'demo-skill', 'agents', 'openai.yaml');
    fs.writeFileSync(mirrorMetadata, 'interface:\n  display_name: "Demo Skill"\n  short_description: "A fixture metadata description for testing"\n');
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /missing field.*default_prompt|physical mirror metadata differs/);
    assert.match(result.output, /fingerprint|demo-skill/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('physical mirror missing the canonical output contract fails validation', () => {
  const tmp = writeFixture({ physical: true });
  try {
    fs.mkdirSync(path.join(tmp, 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'manifests', 'distribution-inventory.json'), JSON.stringify({
      skills: [{ id: 'demo-skill', path: 'skills/demo-skill', surfaces: ['codex-sync'] }],
    }));
    const mirror = path.join(tmp, 'codex', 'skills', 'demo-skill', 'SKILL.md');
    fs.writeFileSync(mirror, fs.readFileSync(mirror, 'utf8').replace(/\n## Output[\s\S]*$/, '\n'));
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /output contract/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fingerprint traversal rejects excessive directory depth before unbounded recursion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-openai-fingerprint-depth-'));
  try {
    let current = root;
    for (let depth = 0; depth < 4; depth += 1) {
      current = path.join(current, `level-${depth}`);
      fs.mkdirSync(current);
    }
    fs.writeFileSync(path.join(current, 'SKILL.md'), 'bounded\n');
    assert.throws(
      () => fingerprintDirectory(root, [], { maxDepth: 2 }),
      /maximum directory depth/i,
    );
    assert.throws(
      () => fingerprintDirectory(root, [], { maxBytes: 1 }),
      /byte budget/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('physical mirror with an incompatible non-empty output contract fails validation', () => {
  const tmp = writeFixture({ physical: true });
  try {
    fs.mkdirSync(path.join(tmp, 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'manifests', 'distribution-inventory.json'), JSON.stringify({
      skills: [{ id: 'demo-skill', path: 'skills/demo-skill', surfaces: ['codex-sync'] }],
    }));
    const mirror = path.join(tmp, 'codex', 'skills', 'demo-skill', 'SKILL.md');
    fs.writeFileSync(mirror, fs.readFileSync(mirror, 'utf8').replace('Return a report with the verified result.', 'Return an unrelated note.'));
    const result = runValidatorOpenaiMetadata(tmp);
    assert.strictEqual(result.status, 1);
    assert.match(result.output, /output contract/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

run('validate-skills');
