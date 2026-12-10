'use strict';

const path = require('node:path');
const {
  DIRECTORY_PLUGIN_NAME,
  DIRECTORY_SKILL_NAMES,
  SKILL_NEXT_MAP_PATH,
  OMITTED_AGENTS,
  SKILL_FRONTMATTER_KEYS,
  AGENT_FRONTMATTER_KEYS,
  hasShebang,
  isForbiddenDirectoryPath,
  isAllowedExtension,
  isNestedSkillMarkdown,
  isOmittedAgentPath,
} = require('./claude-directory-reduction');

const MAX_FILES = 512;
const FILE_BUDGET_HEADROOM_WARN_THRESHOLD = 8;
const FILE_BUDGET_REMEDY = 'reduce the file count, e.g. by sharing one reference file between modes (see ADR-0051)';

// The low-headroom warning for a package of `count` files, or null when the
// package is over the limit or has headroom above the threshold.
function fileBudgetHeadroomWarning(count) {
  const headroom = MAX_FILES - count;
  if (headroom < 0 || headroom > FILE_BUDGET_HEADROOM_WARN_THRESHOLD) return null;
  return {
    file: '.',
    rule: 'file-budget-headroom',
    message: `Directory Plugin has ${count}/${MAX_FILES} files (${headroom} headroom remaining)`,
  };
}
const MAX_NON_IMAGE_BYTES = 256 * 1024;
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|ico)$/i;
const TEXT_EXTENSION = /\.(?:md|txt|json|ya?ml)$/i;
const URL_OR_DHPK_TOKEN = /(https?:\/\/[^\s)>\]"'`]+)|(?<![A-Za-z0-9_-])dhpk:([a-z0-9]+(?:-[a-z0-9]+)*)(?![A-Za-z0-9_-])/g;
const OMITTED_ALL = [...OMITTED_AGENTS];
const OMITTED_REF_PATTERN = new RegExp(`(?<![A-Za-z0-9_-])(${OMITTED_ALL.join('|')})(?![A-Za-z0-9_-])`, 'g');
const SKILL_TOKEN_PATTERN = new RegExp(`(?<![A-Za-z0-9_/-])\\$(${DIRECTORY_SKILL_NAMES.join('|')})(?![A-Za-z0-9_-])`, 'g');
const TOP_LEVEL_SKILL_MARKDOWN = /^skills\/[^/]+\/SKILL\.md$/;
// Pointers the reduction must never leave behind: a Manual Procedure written as if
// it were a script, a packaged-* runner name, or a $SCRIPTS/ helper path.
const UNSHIPPED_SCRIPT_COMMAND = /references\/manual-procedure\.md \([A-Za-z0-9_.-]+\.(?:js|cjs|mjs|sh|py)\)|(?<![A-Za-z0-9_-])packaged-[A-Za-z0-9_.-]+\.(?:js|cjs|mjs|sh|py)(?![A-Za-z0-9_-])|\$\{?SCRIPTS\}?\/[A-Za-z0-9_.-]+/g;
const REFERENCE_FRONTMATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

function checkPlainFrontmatter(file, text, allowedKeys, requiredKeys, rule, errors, expectedName = null) {
  const clean = text.replace(/^\uFEFF/, '');
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    errors.push({ file, rule, message: 'missing plain YAML frontmatter block' });
    return;
  }
  const seen = new Set();
  let parsedName = null;
  const lines = match[1].split(/\r?\n/);
  for (const line of lines) {
    if (/^\s/.test(line)) {
      errors.push({ file, rule, message: 'frontmatter must contain only plain top-level key: value lines' });
      return;
    }
    const pair = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!pair) {
      errors.push({ file, rule, message: `non-plain frontmatter line '${line}'` });
      return;
    }
    const key = pair[1];
    const val = pair[2].trim();
    if (/^[|>](?:[+-]?\d+|\d+[+-]?|[+-])?$/.test(val)) {
      errors.push({ file, rule, message: `frontmatter key '${key}' must not use a block scalar` });
      return;
    }
    if (!allowedKeys.includes(key)) {
      errors.push({ file, rule, message: `disallowed frontmatter key '${key}' (allowed: ${allowedKeys.join(', ')})` });
    }
    if (seen.has(key)) {
      errors.push({ file, rule, message: `duplicate frontmatter key '${key}'` });
    }
    seen.add(key);
    if (key === 'name') {
      parsedName = val.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  for (const required of requiredKeys) {
    if (!seen.has(required)) {
      errors.push({ file, rule, message: `missing required frontmatter key '${required}'` });
    }
  }
  if (expectedName && parsedName && parsedName !== expectedName) {
    errors.push({ file, rule, message: `frontmatter name '${parsedName}' does not match directory '${expectedName}'` });
  }
}

function validateManifest(files, expectedVersion, errors) {
  const manifestPath = '.claude-plugin/plugin.json';
  if (!files.has(manifestPath)) {
    errors.push({ file: manifestPath, rule: 'manifest-contract', message: 'missing .claude-plugin/plugin.json' });
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(files.get(manifestPath).toString('utf8'));
  } catch (error) {
    errors.push({ file: manifestPath, rule: 'manifest-contract', message: `invalid JSON: ${error.message}` });
    return;
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push({ file: manifestPath, rule: 'manifest-contract', message: 'manifest must be a JSON object' });
    return;
  }
  if (manifest.name !== DIRECTORY_PLUGIN_NAME) {
    errors.push({ file: manifestPath, rule: 'manifest-contract', message: `name must be '${DIRECTORY_PLUGIN_NAME}', found '${manifest.name}'` });
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    errors.push({ file: manifestPath, rule: 'manifest-contract', message: `version '${manifest.version}' does not match repository version '${expectedVersion}'` });
  }
  for (const forbiddenKey of ['userConfig', 'hooks', 'mcpServers', 'lspServers', 'monitors', 'icon']) {
    if (Object.prototype.hasOwnProperty.call(manifest, forbiddenKey)) {
      errors.push({ file: manifestPath, rule: 'manifest-contract', message: `manifest must not declare '${forbiddenKey}'` });
    }
  }
  for (const requiredField of ['bugs', 'homepage', 'repository']) {
    if (typeof manifest[requiredField] !== 'string' || manifest[requiredField].trim() === '') {
      errors.push({ file: manifestPath, rule: 'manifest-contract', message: `manifest must declare '${requiredField}'` });
    }
  }
  if (!Array.isArray(manifest.agents)) {
    errors.push({ file: manifestPath, rule: 'manifest-contract', message: 'manifest must declare agents array' });
    return;
  }
  const declaredAgents = new Set(manifest.agents.map((entry) => String(entry).replace(/^\.\//, '')));
  for (const declared of declaredAgents) {
    if (!files.has(declared)) {
      errors.push({ file: manifestPath, rule: 'manifest-contract', message: `declared agent '${declared}' is missing from package` });
    }
  }
  for (const file of files.keys()) {
    if (/^agents\/[^/]+\.md$/.test(file) && !declaredAgents.has(file)) {
      errors.push({ file: manifestPath, rule: 'manifest-contract', message: `agent '${file}' is present in package but omitted from manifest.agents` });
    }
  }
}

function validateReadme(files, errors) {
  if (!files.has('LICENSE')) {
    errors.push({ file: 'LICENSE', rule: 'readme-contract', message: 'missing LICENSE' });
  }
  if (!files.has('README.md')) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: 'missing README.md' });
    return;
  }
  const text = files.get('README.md').toString('utf8');
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 40) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: `README.md must have at least 40 words (found ${words.length})` });
  }
  if (!text.includes('/plugin marketplace add hmj1026/dhpk') || !text.includes('/plugin install dhpk@dhpk')) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: 'README.md must explain how to install the Full Plugin from the Repository Marketplace' });
  }
  if (!/do not enable|keep only one|not.*both/i.test(text) || !text.includes('dhpk-lite')) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: 'README.md must state that dhpk and dhpk-lite should not be enabled together' });
  }
  if (!text.includes('## What `dhpk-lite` runs and sends')) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: 'README.md must disclose what dhpk-lite runs and sends' });
  }
  if (!text.includes('mode: manual')) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: 'README.md must explain Manual Procedures (mode: manual)' });
  }
  const missingMentions = OMITTED_AGENTS.filter((name) => !text.includes(name));
  if (missingMentions.length > 0) {
    errors.push({ file: 'README.md', rule: 'readme-contract', message: `README.md must list omitted agents: ${missingMentions.join(', ')}` });
  }
}

function validateSkillAllowlist(files, errors) {
  const allowed = new Set(DIRECTORY_SKILL_NAMES);
  for (const file of files.keys()) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    if (!match || allowed.has(match[1])) continue;
    errors.push({ file, rule: 'skill-allowlist', message: `shipped skill '${match[1]}' is missing from DIRECTORY_SKILL_NAMES, so its $${match[1]} tokens are not rewritten` });
  }
}

function validateSkillNextMap(files, errors) {
  if (!files.has(SKILL_NEXT_MAP_PATH)) {
    errors.push({ file: SKILL_NEXT_MAP_PATH, rule: 'skill-next-map', message: `missing relocated routing data file '${SKILL_NEXT_MAP_PATH}'` });
    return;
  }
  try {
    const data = JSON.parse(files.get(SKILL_NEXT_MAP_PATH).toString('utf8'));
    if (!data || data.schema !== 'dhpk.skill-next-map.v1' || !data.skills || typeof data.skills !== 'object' || Array.isArray(data.skills)) {
      errors.push({ file: SKILL_NEXT_MAP_PATH, rule: 'skill-next-map', message: 'invalid skill-next-map schema' });
    }
  } catch (error) {
    errors.push({ file: SKILL_NEXT_MAP_PATH, rule: 'skill-next-map', message: `invalid JSON: ${error.message}` });
  }

  for (const [file, buffer] of files) {
    if (!TEXT_EXTENSION.test(file) || file === SKILL_NEXT_MAP_PATH) continue;
    const text = buffer.toString('utf8');
    if (text.includes('skills/flow-guide/references/skill-next-map.json')) {
      errors.push({ file, rule: 'skill-next-map', message: 'references omitted skills/flow-guide/references/skill-next-map.json instead of package skill-next-map.json' });
      continue;
    }
    for (const match of text.matchAll(/([^\s`("']*skill-next-map\.json)/g)) {
      const ref = match[1];
      if (/^https?:\/\//.test(ref)) continue;
      if (ref === SKILL_NEXT_MAP_PATH || ref === `./${SKILL_NEXT_MAP_PATH}`) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), ref));
      if (resolved.startsWith('..') || !files.has(resolved)) {
        errors.push({ file, rule: 'skill-next-map', message: `skill-next-map reference '${ref}' does not resolve inside the package` });
      }
    }
  }
}

// A scripts/ reference counts as removed when the Full Plugin ships it (relative
// to the skill directory or the package root) and the Directory Plugin does not.
// Without a Full Plugin tree to compare, every scripts/ reference is reported.
// `$PROJECT_DIR/scripts/` is the consumer's own file and is never a reference to one.
function isRemovedScriptPath(file, ref, files, fullPluginHasFile) {
  const skillRoot = file.split('/').slice(0, 2).join('/');
  const candidates = [`${skillRoot}/${ref}`, ref];
  if (candidates.some((candidate) => files.has(candidate))) return false;
  if (!fullPluginHasFile) return true;
  return candidates.some(fullPluginHasFile);
}

function checkDirectoryPluginReport(files, { version: expectedVersion, symlinkErrors = [], fullPluginHasFile } = {}) {
  if (!(files instanceof Map)) {
    return {
      ok: false,
      errors: [{ file: '.', rule: 'input', message: 'Directory Plugin files must be a Map of path to Buffer' }],
      warnings: [],
      fileCount: 0,
      fileLimit: MAX_FILES,
    };
  }
  const errors = [...symlinkErrors];
  const warnings = [];

  if (files.size > MAX_FILES) {
    errors.push({
      file: '.',
      rule: 'file-budget',
      message: `Directory Plugin has ${files.size} files (limit ${MAX_FILES}); ${FILE_BUDGET_REMEDY}`,
    });
  } else {
    const headroomWarning = fileBudgetHeadroomWarning(files.size);
    if (headroomWarning) warnings.push(headroomWarning);
  }

  for (const [file, buffer] of files) {
    if (isForbiddenDirectoryPath(file)) {
      errors.push({ file, rule: 'forbidden-path', message: `forbidden path '${file}' in Directory Plugin` });
    }
    if (isNestedSkillMarkdown(file)) {
      errors.push({ file, rule: 'no-nested-skill-md', message: 'nested Specialist Reference files under skills/*/references/** must be renamed to REFERENCE.md' });
    }
    if (isOmittedAgentPath(file)) {
      errors.push({ file, rule: 'omitted-agent', message: 'omitted external CLI agent must not ship in Directory Plugin' });
    }
    if (!isAllowedExtension(file)) {
      errors.push({ file, rule: 'allowed-file-type', message: `disallowed file extension for '${file}'` });
    }
    if (hasShebang(buffer)) {
      errors.push({ file, rule: 'no-shebang', message: 'file starts with #! shebang' });
    }
    if (!IMAGE_EXTENSION.test(file) && buffer.length > MAX_NON_IMAGE_BYTES) {
      errors.push({ file, rule: 'file-budget', message: `non-image file is ${buffer.length} bytes (limit ${MAX_NON_IMAGE_BYTES})` });
    }

    if (TOP_LEVEL_SKILL_MARKDOWN.test(file)) {
      const topSkillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
      checkPlainFrontmatter(
        file,
        buffer.toString('utf8'),
        SKILL_FRONTMATTER_KEYS,
        SKILL_FRONTMATTER_KEYS,
        'skill-frontmatter',
        errors,
        topSkillMatch ? topSkillMatch[1] : null,
      );
    } else if (/^skills\/.+\/REFERENCE\.md$/.test(file)) {
      if (REFERENCE_FRONTMATTER.test(buffer.toString('utf8'))) {
        errors.push({ file, rule: 'no-nested-skill-md', message: 'nested REFERENCE.md must not carry standalone skill frontmatter' });
      }
    } else if (/^agents\/[^/]+\.md$/.test(file)) {
      checkPlainFrontmatter(file, buffer.toString('utf8'), AGENT_FRONTMATTER_KEYS, ['name', 'description'], 'agent-frontmatter', errors);
    }

    if (TEXT_EXTENSION.test(file)) {
      const text = buffer.toString('utf8');
      const stripped = text.replace(URL_OR_DHPK_TOKEN, (whole, url) => (url ? '' : whole));
      for (const m of stripped.matchAll(/(?<![A-Za-z0-9_-])dhpk:([a-z0-9]+(?:-[a-z0-9]+)*)(?![A-Za-z0-9_-])/g)) {
        errors.push({ file, rule: 'namespace-rewrite', message: `unrewritten namespace 'dhpk:${m[1]}'` });
      }
      for (const m of stripped.matchAll(SKILL_TOKEN_PATTERN)) {
        errors.push({ file, rule: 'namespace-rewrite', message: `unrewritten skill token '$${m[1]}'` });
      }
      if ((file.endsWith('.md') || file.endsWith('.json')) && file !== 'README.md') {
        const warned = new Set();
        for (const m of text.matchAll(OMITTED_REF_PATTERN)) {
          if (!warned.has(m[1])) {
            warned.add(m[1]);
            warnings.push({ file, rule: 'omitted-reference', target: m[1], message: `references omitted capability '${m[1]}'` });
          }
        }
      }
      if (file.startsWith('skills/') && (file.endsWith('.md') || file.endsWith('.json'))) {
        const reportedCommands = new Set();
        for (const m of stripped.matchAll(UNSHIPPED_SCRIPT_COMMAND)) {
          if (reportedCommands.has(m[0])) continue;
          reportedCommands.add(m[0]);
          errors.push({ file, rule: 'unshipped-script-command', target: m[0], message: `points Claude at unshipped script '${m[0]}'` });
        }
        const reportedScripts = new Set();
        for (const m of stripped.matchAll(/(?<![A-Za-z0-9_-])(?<!\$PROJECT_DIR\/)(scripts\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)/g)) {
          if (!reportedScripts.has(m[1]) && isRemovedScriptPath(file, m[1], files, fullPluginHasFile)) {
            reportedScripts.add(m[1]);
            errors.push({ file, rule: 'removed-script-reference', target: m[1], message: `references removed script path '${m[1]}'` });
          }
        }
      }
    }
  }

  validateManifest(files, expectedVersion, errors);
  validateReadme(files, errors);
  validateSkillAllowlist(files, errors);
  validateSkillNextMap(files, errors);

  return { ok: errors.length === 0, errors, warnings, fileCount: files.size, fileLimit: MAX_FILES };
}

module.exports = {
  checkDirectoryPluginReport,
  DIRECTORY_FILE_LIMIT: MAX_FILES,
  FILE_BUDGET_HEADROOM_WARN_THRESHOLD,
  FILE_BUDGET_REMEDY,
  fileBudgetHeadroomWarning,
};
