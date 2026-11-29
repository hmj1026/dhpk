'use strict';

const path = require('node:path');

// A Markdown mention may be file-relative (for example ../SKILL.md) or
// package-root-relative (for example skills/a/references/b/SKILL.md). Only
// known nested entries are rewritten; unrelated prose keeps its original text.
const SKILL_MARKDOWN_MENTION = /(?<![\w/.-])((?:\.{1,2}\/|[\w.-]+\/)*)SKILL\.md(?![\w/-]|\.[\w-])/g;
const BARE_SKILL_MARKDOWN = /(?<![\w/.-])SKILL\.md(?![\w/-]|\.[\w-])/g;

function rewriteNestedSkillMentions(text, { filePath, entries, dirs, referenceEntry = 'REFERENCE.md' } = {}) {
  const base = path.posix.dirname(filePath);
  const knownEntries = entries instanceof Set ? entries : new Set(entries || []);
  const resolved = String(text).replace(SKILL_MARKDOWN_MENTION, (match, prefix) => {
    const fileRelative = path.posix.normalize(path.posix.join(base, `${prefix}SKILL.md`));
    const rootRelative = path.posix.normalize(`${prefix}SKILL.md`);
    return (knownEntries.has(fileRelative) || knownEntries.has(rootRelative))
      ? `${prefix}${referenceEntry}`
      : match;
  });
  const nestedDirs = Array.isArray(dirs) ? dirs : [];
  return nestedDirs.some((dir) => filePath.startsWith(`${dir}/`))
    ? resolved.replace(BARE_SKILL_MARKDOWN, referenceEntry)
    : resolved;
}

module.exports = { rewriteNestedSkillMentions };
