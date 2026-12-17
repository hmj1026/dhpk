'use strict';

const path = require('node:path');
const { collectFileMapClosure } = require('./installer-modules');

// Runtime-file selection for the Full Plugin (Claude Code package distributed
// through the Repository Marketplace at dist/claude-marketplace/package). The
// instruction-only Directory Plugin (dhpk-lite at dist/claude-directory/package)
// reduces from this selected tree.
//
// The package carries only files that run or that Claude loads.  Documentation,
// the build, CI, release, and maintainer scripts, per-skill build metadata,
// eval fixtures, and the libraries only the build uses are dropped, even when
// a maintainer skill mentions them.  Claude's directory limit is 512 files, so
// every file that does not run costs a file that does.  Pure: takes and returns
// a Map of destination path to { content: Buffer, ... }.

const NEVER_SHIPPED = Object.freeze([
  'docs/',
  'scripts/build/', 'scripts/ci/', 'scripts/release/', 'scripts/maintainer/', 'scripts/validate/', 'scripts/codemaps/',
]);

// scripts/ci/_lib is a shared library that runtime scripts require, minus the
// two modules only the generators use.
const RUNTIME_EXCEPTIONS = Object.freeze(['scripts/ci/_lib/']);

// Runtime entries that carry a package-local CommonJS closure.
const PACKAGE_RUNTIME_ENTRIES = Object.freeze(['scripts/claude-duplicate-remediation.js']);

// Files under a skill directory that Claude never reads: the per-skill
// distribution record, the OpenAI listing metadata, and eval fixtures.
const SKILL_BUILD_FILE = /^skills\/(?:.+\/)?(?:distribution\.yaml|agents\/openai\.yaml)$/;
const SKILL_EVAL_FILE = /^skills\/(?:.+\/)?(?:evals\/|scripts\/check-golden\.sh$)/;

// Stack skills compile into flow-drive's reference tree.  They ship in
// dhpk-stacks as top-level skills, so the Full Plugin does not carry them.
const STACK_SKILL_IDS = Object.freeze(['swift', 'php', 'laravel', 'yii1', 'js-static-checks', 'python', 'react', 'nextjs']);
const STACK_SKILL_FILE = new RegExp(`^skills/flow-drive/references/(${STACK_SKILL_IDS.join('|')})/`);

// Maps a compiled core path of a stack skill to its dhpk-stacks path, or null.
function stackSkillDestination(destination) {
  const match = STACK_SKILL_FILE.exec(destination);
  if (!match || isBuildOnly(destination)) return null;
  return `skills/${match[1]}/${destination.slice(match[0].length)}`;
}

// Build-only non-lib files: nothing a hook, command, agent, or skill runs
// requires them.  All scripts/lib/* files are excluded by default unless
// reachable via require() from a selected runtime script or listed in
// RUNTIME_LIB_ENTRIES.
const BUILD_ONLY_FILES = Object.freeze([
  // The command facade and workspace inventory CLI require a source checkout;
  // neither is a Host runtime entry in the Plugin packages.
  'bin/dhpk',
  'scripts/agy-adapt-agents.js', 'scripts/check-cross-cli-drift.sh', 'scripts/check-portability.sh',
  'scripts/gen-codex-agents.js', 'scripts/dhpk-distribution.js',
  'scripts/ci/_lib/codex-runtime.js', 'scripts/ci/_lib/skill-distribution-generator.js',
  // Checkout installer chain.  harness-setup ships its own installer modules under the skill directory;
  // the two scripts/hooks/install-*.sh entries stay because they tell a plugin-only user to use a checkout.
  'scripts/dhpk-install.js', 'scripts/dhpk-harness.js', 'scripts/install.sh', 'scripts/setup/install-assets.sh',
  ...[
    'claude-user-config-legacy', 'claude-user-config-metadata',
    'command-skill-dispositions', 'discovery-budgets', 'listing-metadata', 'marketplace-runtime-acceptance',
    'marketplace-selection', 'skill-directory-coverage', 'skill-resource-copies', 'skill-resources',
  ].map((name) => `manifests/${name}.json`),
]);

// scripts/lib/* entries invoked by shell hooks/scripts or dynamic loaders
// rather than static require() calls.
const RUNTIME_LIB_ENTRIES = Object.freeze([
  'scripts/lib/distribution-inventory.js',
  'scripts/lib/flow-handoff-contract.js',
  'scripts/lib/package-root.js',
  'scripts/lib/partial-writer-handoff.js',
  'scripts/lib/resolve-invocation-class.js',
  'scripts/lib/runner-utils.js',
]);

const isBuildOnly = (destination) => BUILD_ONLY_FILES.includes(destination)
  || SKILL_BUILD_FILE.test(destination) || SKILL_EVAL_FILE.test(destination);

const isRuntimeFile = (destination) => {
  if (destination.startsWith('scripts/lib/')) return false;
  if (isBuildOnly(destination) || STACK_SKILL_FILE.test(destination)) return false;
  return RUNTIME_EXCEPTIONS.some((prefix) => destination.startsWith(prefix))
    || !NEVER_SHIPPED.some((prefix) => destination.startsWith(prefix));
};

// These installer dependencies also serve entrypoints in the Full Plugin root.
const SHARED_INSTALLER_RUNTIME = new Set([
  'bounded-filesystem', 'content-fingerprint', 'distribution-compiler',
  'distribution-projection-contract', 'host-registry-state', 'plan-boundary-envelope',
  'project-agent-projection-plan', 'skill-usage',
].map((name) => `scripts/lib/${name}.js`));

function resolveLocalRequire(files, fromFile, spec) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}.cjs`, `${base}/index.js`]) {
    if (files.has(candidate)) return candidate;
  }
  return null;
}

function collectReachableRuntimeLibs(files, roots) {
  const visited = new Set(roots);
  const queue = [...roots];
  const libs = new Set();
  while (queue.length > 0) {
    const file = queue.shift();
    if (file.startsWith('scripts/lib/')) libs.add(file);
    if (!/\.(?:js|cjs)$/.test(file)) continue;
    const entry = files.get(file);
    if (!entry || !entry.content) continue;
    const text = Buffer.isBuffer(entry.content) ? entry.content.toString('utf8') : String(entry.content);
    for (const [, spec] of text.matchAll(/require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
      const target = resolveLocalRequire(files, file, spec);
      if (target && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }
  return libs;
}

function selectRuntimeFiles(files) {
  // The Stacks package and partial source trees may omit these entry scripts.
  const runtimeClosure = new Set(PACKAGE_RUNTIME_ENTRIES
    .filter((entry) => files.has(entry))
    .flatMap((entry) => collectFileMapClosure(files, entry)));

  const baseRoots = [...files.keys()].filter((destination) => isRuntimeFile(destination) && /\.(?:js|cjs)$/.test(destination));
  for (const entry of RUNTIME_LIB_ENTRIES) {
    if (files.has(entry)) baseRoots.push(entry);
  }
  const reachableLibs = collectReachableRuntimeLibs(files, baseRoots);

  return new Map([...files].filter(([destination]) => {
    if (runtimeClosure.has(destination)) return true;
    if (destination.startsWith('scripts/lib/')) {
      if (!reachableLibs.has(destination)) return false;
      const copiedIntoInstaller = files.has(`skills/harness-setup/${destination}`);
      return !copiedIntoInstaller || SHARED_INSTALLER_RUNTIME.has(destination);
    }
    return isRuntimeFile(destination);
  }));
}

module.exports = {
  selectRuntimeFiles,
  isRuntimeFile,
  stackSkillDestination,
  NEVER_SHIPPED,
  BUILD_ONLY_FILES,
  RUNTIME_LIB_ENTRIES,
  STACK_SKILL_IDS,
};
