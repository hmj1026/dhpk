'use strict';

// The shared skills/ tree of dist/plugin/: every Host loads the same set. The
// compiled skill content is the one the Claude package already ships, so this
// module only selects its skills/ entries from the canonical runtime map.

//
// Nested Specialist Reference entries (skills/<skill>/references/**/SKILL.md)
// are reduced the way the Claude Directory Plugin and the public plugin reduce
// them: renamed to REFERENCE.md, stripped of standalone skill frontmatter, and
// every mention rewritten. Codex scans skills/ recursively, so a nested
// SKILL.md would otherwise surface as a standalone skill.

const path = require('node:path');
const { buildCanonicalRuntimeMap } = require('../ci/gen-claude-marketplace-package');
const {
  REFERENCE_ENTRY,
  isNestedSkillMarkdown,
  stripYamlFrontmatter,
  rewriteNestedSkillMentions,
} = require('../lib/claude-directory-reduction');

const ROOT = path.join(__dirname, '..', '..');

function reduceNestedReferences(skills) {
  const nestedEntries = new Set([...skills.keys()].filter(isNestedSkillMarkdown));
  const nestedDirs = [...nestedEntries].map((entry) => path.posix.dirname(entry));
  const reduced = new Map();
  for (const [destination, file] of skills) {
    const isEntry = nestedEntries.has(destination);
    const outDestination = isEntry ? `${path.posix.dirname(destination)}/${REFERENCE_ENTRY}` : destination;
    let content = file.content;
    if (destination.endsWith('.md')) {
      const text = content.toString('utf8');
      const body = isEntry ? stripYamlFrontmatter(text) : text;
      content = Buffer.from(rewriteNestedSkillMentions(destination, body, nestedEntries, nestedDirs), 'utf8');
    }
    reduced.set(outDestination, { content, mode: file.mode });
  }
  return new Map([...reduced].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

// Pure: returns Map<relPath, { content, mode }> sorted by path; writes nothing.
function buildCoreSkills({ root = ROOT, version } = {}) {
  const runtime = buildCanonicalRuntimeMap(root, { version });
  const skills = new Map();
  for (const destination of [...runtime.keys()].sort()) {
    if (!destination.startsWith('skills/')) continue;
    const file = runtime.get(destination);
    skills.set(destination, { content: Buffer.from(file.content), mode: file.mode });
  }
  return reduceNestedReferences(skills);
}

module.exports = { buildCoreSkills };
