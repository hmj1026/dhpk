'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { rewriteNestedSkillMentions } = require('../scripts/lib/package-reduction');

test('only complete nested SKILL.md filenames are rewritten', () => {
  const dir = 'skills/a/references/b';
  const original = `${dir}/SKILL.md`;
  const rewritten = `${dir}/REFERENCE.md`;
  const options = { filePath: `${dir}/note.md`, entries: [original], dirs: [dir] };
  const text = `${original}.bak SKILL.mdx SKILL.md.bak [entry](${original}#example) See SKILL.md.`;
  const expected = `${original}.bak SKILL.mdx SKILL.md.bak [entry](${rewritten}#example) See REFERENCE.md.`;
  assert.strictEqual(rewriteNestedSkillMentions(text, options), expected);
});

run('package-reduction');
