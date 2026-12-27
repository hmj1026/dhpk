'use strict';

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { parseCodexSkillListing, codexLiveDuplicates, liveLayer } = require('../scripts/lib/host-skill-listing');
const hostObservation = require('../scripts/lib/host-observation');

const PROJECT_ROOT = '/work/proj/.agents/skills';
const USER_ROOT = '/home/user/.agents/skills';

function skillsBlock(entries) {
  return [
    '<skills_instructions>',
    '## Skills',
    '### Skill roots',
    `- \`r0\` = \`${USER_ROOT}\``,
    `- \`r1\` = \`${PROJECT_ROOT}\``,
    '### Available skills',
    ...entries,
    '</skills_instructions>',
  ].join('\n');
}

// Mirrors the codex-cli prompt-input shape: many unrelated strings before the
// skills block, which itself sits several levels deep.
function payloadWith(block, leadingStrings = 60) {
  const filler = Array.from({ length: leadingStrings }, (_, i) => ({ type: 'input_text', text: `filler ${i}` }));
  return JSON.stringify([
    { role: 'developer', content: filler },
    { role: 'developer', content: [{ type: 'input_text', text: block }] },
  ]);
}

const NAMESPACED = [
  '- proj:alpha: Alpha skill. (file: r1/alpha/SKILL.md)',
  '- proj:beta: Beta skill. (file: r1/beta/SKILL.md)',
  '- alpha: User alpha skill. (file: r0/alpha/SKILL.md)',
];

test('testParseCodexSkillListing_blockAfterManyStrings_parsesSkills', () => {
  const result = parseCodexSkillListing(payloadWith(skillsBlock(NAMESPACED), 200));
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.skills.length, 3);
});

test('testParseCodexSkillListing_namespacedEntries_yieldSkillIdentityAndKeepExposedName', () => {
  const { skills } = parseCodexSkillListing(payloadWith(skillsBlock(NAMESPACED)));
  assert.deepStrictEqual(skills.map((skill) => skill.name), ['alpha', 'beta', 'alpha']);
  assert.deepStrictEqual(skills.map((skill) => skill.exposedName), ['proj:alpha', 'proj:beta', 'alpha']);
  assert.strictEqual(skills[0].path, path.resolve(PROJECT_ROOT, 'alpha'));
  assert.strictEqual(skills[2].path, path.resolve(USER_ROOT, 'alpha'));
});

test('testCodexLiveDuplicates_namespacedAndPlainSameIdentity_reportsOneGroupWithTwoPaths', () => {
  const { skills } = parseCodexSkillListing(payloadWith(skillsBlock(NAMESPACED)));
  const groups = codexLiveDuplicates(skills);
  assert.strictEqual(groups.length, 1, JSON.stringify(groups));
  assert.strictEqual(groups[0].skillIdentity, 'alpha');
  assert.deepStrictEqual(
    groups[0].entries.map((entry) => entry.path),
    [path.resolve(PROJECT_ROOT, 'alpha'), path.resolve(USER_ROOT, 'alpha')].sort(),
  );
  assert.ok(!groups.some((group) => group.skillIdentity === 'proj'));
});

test('testParseCodexSkillListing_descriptionWithColons_nameStaysCorrect', () => {
  const block = skillsBlock([
    '- proj:gamma: Use when: a user asks about foo:bar or key: value pairs. (file: r1/gamma/SKILL.md)',
    '- delta: Note: colons: everywhere (file: r0/delta/SKILL.md)',
  ]);
  const { skills } = parseCodexSkillListing(payloadWith(block));
  assert.deepStrictEqual(skills.map((skill) => skill.name), ['gamma', 'delta']);
  assert.deepStrictEqual(skills.map((skill) => skill.exposedName), ['proj:gamma', 'delta']);
});

test('testCodexLiveDuplicates_projectNamespaceOnly_noGroupNamedAfterNamespace', () => {
  const { skills } = parseCodexSkillListing(payloadWith(skillsBlock([
    '- proj:alpha: A. (file: r1/alpha/SKILL.md)',
    '- proj:beta: B. (file: r1/beta/SKILL.md)',
  ])));
  assert.deepStrictEqual(codexLiveDuplicates(skills), []);
});

test('testParseCodexSkillListing_noSkillsBlock_isUnparseable', () => {
  const result = parseCodexSkillListing(JSON.stringify([{ content: [{ text: 'nothing here' }] }]));
  assert.deepStrictEqual(result, { ok: false, reason: 'host-cli-unparseable' });
});

test('testParseCodexSkillListing_invalidJson_isUnparseable', () => {
  assert.deepStrictEqual(parseCodexSkillListing('not json'), { ok: false, reason: 'host-cli-unparseable' });
});

test('testHostObservation_reExportsTheLiveLayerParsers_sameFunctions', () => {
  assert.strictEqual(hostObservation.parseCodexSkillListing, parseCodexSkillListing);
  assert.strictEqual(hostObservation.codexLiveDuplicates, codexLiveDuplicates);
  assert.strictEqual(typeof hostObservation.parseClaudePluginListing, 'function');
});

test('testLiveLayer_refusedShim_givesShimReason', () => {
  const live = liveLayer('claude', {
    offline: false, probes: { claude: { errorCode: 'CLI_VERSION_MANAGER_SHIM', exitCode: null } },
  });
  assert.deepStrictEqual([live.verdict, live.reason], ['UNAVAILABLE', 'host-cli-version-manager-shim']);
});

run('host-skill-listing');
