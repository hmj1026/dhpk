'use strict';

// The shared skills/ tree of dist/plugin/: every Host loads the same set. The
// compiled skill content is the one the Claude package already ships, so this
// module only selects its skills/ entries from the canonical runtime map.

const path = require('node:path');
const { buildCanonicalRuntimeMap } = require('../ci/gen-claude-marketplace-package');

const ROOT = path.join(__dirname, '..', '..');

// Pure: returns Map<relPath, { content, mode }> sorted by path; writes nothing.
function buildCoreSkills({ root = ROOT, version } = {}) {
  const runtime = buildCanonicalRuntimeMap(root, { version });
  const skills = new Map();
  for (const destination of [...runtime.keys()].sort()) {
    if (!destination.startsWith('skills/')) continue;
    const file = runtime.get(destination);
    skills.set(destination, { content: file.content, mode: file.mode });
  }
  return skills;
}

module.exports = { buildCoreSkills };
