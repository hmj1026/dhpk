'use strict';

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

// Build-only modules: nothing a hook, command, agent, or skill runs requires
// them.  tests/directory-plugin-runtime.test.js proves the shipped tree never
// requires one of these.
const BUILD_ONLY_FILES = Object.freeze([
  // The command facade and workspace inventory CLI require a source checkout;
  // neither is a Host runtime entry in the Plugin packages.
  'bin/dhpk', 'scripts/lib/agent-safety-policy-loader.js', 'scripts/lib/dhpk-check-paths.js',
  'scripts/lib/dhpk-project-claude.js', 'scripts/lib/dhpk-project-codex.js',
  'scripts/lib/dhpk-project-host-merge.js', 'scripts/lib/dhpk-project-srt.js',
  'scripts/lib/dhpk-run.js',
  'scripts/agy-adapt-agents.js', 'scripts/check-cross-cli-drift.sh', 'scripts/check-portability.sh',
  'scripts/gen-codex-agents.js', 'scripts/dhpk-distribution.js',
  'scripts/lib/python-import-closure.js', 'scripts/lib/python-import-closure.py',
  'scripts/ci/_lib/codex-runtime.js', 'scripts/ci/_lib/skill-distribution-generator.js',
  // Checkout installer chain.  harness-setup ships its own installer modules under the skill directory;
  // the two scripts/hooks/install-*.sh entries stay because they tell a plugin-only user to use a checkout.
  'scripts/dhpk-install.js', 'scripts/dhpk-harness.js', 'scripts/install.sh', 'scripts/setup/install-assets.sh',
  ...['codex', 'codex-cli', 'codex-filesystem', 'codex-reconciliation', 'project-sync', 'python-compat'].map((name) => `scripts/lib/install-adapters/${name}.js`),
  ...[
    'agent-frontmatter', 'capability-bundle-selection', 'consumer-runtime-preflight', 'cursor-consumer-evidence',
    'dhpk-install-consumer-probe', 'dhpk-install-consumer-verify', 'dhpk-install-lifecycle', 'dhpk-install-recover',
    'dhpk-install-status', 'dhpk-install-status-remediation', 'harness', 'harness-receipt', 'harness-result',
    'install-history', 'installer-modules', 'marketplace-skill-content', 'native-shared-skill-install', 'physical-file', 'platform-provenance',
    'portable-core-export', 'portable-skill-metadata', 'profile-projection-sets', 'project-agent-projection-publisher',
    'projection-artifact-store', 'projection-journal', 'receipt-json-primitives', 'receipt-primitives',
    'receipt-store-budget', 'redaction', 'release-artifact-manifest', 'release-evidence', 'secret-patterns',
    'shared-projection-bindings', 'standalone-skill-dependencies',
    'agent-plugin-package', 'agents-skills-package', 'agents-skills-retirement', 'agy-plugin-install',
    'agy-plugin-package', 'assertion-evidence', 'bounded-child-process', 'capability-bundle-activation',
    'changelog-fragments', 'ci-evidence', 'ci-plan', 'ci-runner-recovery', 'claude-capability-bundle',
    'claude-directory-reduction', 'manual-procedure-covered-scripts', 'package-reduction',
    'codex-role-neighbors',
    'command-namespace', 'cross-cli-parity', 'cursor-harness-adapt', 'cursor-plugin-package',
    'cursor-session-home', 'cursor-sync-package', 'dhpk-distribution', 'directory-plugin-conformance', 'directory-plugin-runtime',
    'discovery-budget', 'dispatch-projection', 'distribution-preview', 'file-tree',
    'gate-runner', 'gh', 'host-cli-probe', 'host-observation', 'host-skill-listing', 'host-manifests', 'host-package-pipeline',
    'markdown-link-sanitizer', 'marketplace-host-publication',
    'marketplace-runtime-acceptance', 'marketplace-selection', 'native-agent-support', 'on-demand-packages',
    'openai-submission-assets', 'openai-submission-command', 'openai-submission-package',
    'openai-submission-zip', 'plugin-user-config-metadata', 'provider-adapter', 'public-plugin-layout',
    'public-plugin-paths', 'public-plugin-tree', 'publication-conformance', 'reference-registry',
    'release-parity', 'release-probe-batch', 'release-publication-bundle', 'release-rehearsal', 'rule-activation-map',
    'skill-command-generation', 'skill-directory-coverage', 'skill-distribution-compile',
    'skill-distribution-extract', 'skill-distribution-source', 'skill-next-map', 'skill-resource-sync',
    'standalone-package-assets', 'terminate-process-group', 'test-run-lock', 'test-schedule', 'toolchain-identity', 'workflow-package-closure',
  ].map((name) => `scripts/lib/${name}.js`),
  // Policy reference resolver; no shipped consumer yet. Remove when a shipped runtime requires it.
  'scripts/lib/agent-safety-policy.js',
  'scripts/lib/install-prompts.sh',
  ...[
    'claude-user-config-legacy', 'claude-user-config-metadata',
    'command-skill-dispositions', 'discovery-budgets', 'listing-metadata', 'marketplace-runtime-acceptance',
    'marketplace-selection', 'skill-directory-coverage', 'skill-resource-copies', 'skill-resources',
  ].map((name) => `manifests/${name}.json`),
]);

const isBuildOnly = (destination) => BUILD_ONLY_FILES.includes(destination)
  || SKILL_BUILD_FILE.test(destination) || SKILL_EVAL_FILE.test(destination);

const isRuntimeFile = (destination) => {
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

function selectRuntimeFiles(files) {
  // The Stacks package and partial source trees may omit these entry scripts.
  const runtimeClosure = new Set(PACKAGE_RUNTIME_ENTRIES
    .filter((entry) => files.has(entry))
    .flatMap((entry) => collectFileMapClosure(files, entry)));
  return new Map([...files].filter(([destination]) => {
    if (runtimeClosure.has(destination)) return true;
    if (!isRuntimeFile(destination)) return false;
    const copiedIntoInstaller = destination.startsWith('scripts/lib/')
      && files.has(`skills/harness-setup/${destination}`);
    return !copiedIntoInstaller || SHARED_INSTALLER_RUNTIME.has(destination);
  }));
}

module.exports = { selectRuntimeFiles, isRuntimeFile, stackSkillDestination, NEVER_SHIPPED, BUILD_ONLY_FILES, STACK_SKILL_IDS };
