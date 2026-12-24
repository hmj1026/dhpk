'use strict';

// Version-parity checks for one release target across every retained
// version-bearing surface: the Claude plugin manifest, Portable Core host
// manifests, standard Agent Plugin, native AGY plugin, Cursor Plugin manifests
// plus owner-scoped receipts, marketplace descriptor, the tracked generated
// Claude marketplace package manifest, and the CHANGELOG.md release heading.
// Composes (does not replace)
// the pairwise manifest parity already covered by the package validation tests.

const fs = require('fs');
const path = require('path');

const {
  declaredOutputs,
  readDeclaredVersion,
  readSourceVersion,
  renderOpenaiSubmissionManifest,
  undeclaredManifests,
  versionBearingPaths,
} = require('./host-manifests');
// A generated file that embeds the version, so a release rewrites it.
const { OUTPUT: CODEX_AGENTS_PAYLOAD_PATH } = require('../ci/gen-codex-agents-payload');

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

const MANIFEST_PATHS = versionBearingPaths();

// Directories that `prepare-release.js write` regenerates wholesale, and the
// fragment directory whose promoted entries it deletes. Together with the
// field-patched manifests and CHANGELOG.md they form the complete
// set of paths a release-preparation commit may touch.
const REGENERATED_RELEASE_DIRS = [
  'dist/claude-marketplace/package/',
  'dist/claude-marketplace/stacks-package/',
  'dist/claude-directory/package/',
  'dist/plugin/',
  'dist/stacks/',
];

const CHANGELOG_FRAGMENT_DIR = 'changelog.d/';

// Release scope as ordered {kind, path} entries: `file` is an exact path,
// `dir` a prefix any change under which is permitted, and `deleted` a prefix
// under which only deletions are permitted.
function releaseScope() {
  const files = ['CHANGELOG.md', ...MANIFEST_PATHS, CODEX_AGENTS_PAYLOAD_PATH]
    .filter((relPath) => !REGENERATED_RELEASE_DIRS.some((dir) => relPath.startsWith(dir)));
  return [
    ...files.map((relPath) => ({ kind: 'file', path: relPath })),
    ...REGENERATED_RELEASE_DIRS.map((dir) => ({ kind: 'dir', path: dir })),
    { kind: 'deleted', path: CHANGELOG_FRAGMENT_DIR },
  ];
}

function readManifestVersion(root, relPath) {
  if (relPath === 'package.json') return readSourceVersion(root);
  const output = declaredOutputs().find((o) => o.path === relPath);
  return readDeclaredVersion(root, output);
}

function readChangelogHeadingVersion(root, targetVersion) {
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const pattern = new RegExp(`^## ${targetVersion.replace(/\./g, '\\.')} `, 'm');
  return pattern.test(changelog);
}

// The OpenAI submission manifest has no committed file: it is rendered from the
// listing metadata source and package.json, so its version is the source's.
function checkOpenaiSubmissionManifest(root, targetVersion) {
  try {
    const rendered = renderOpenaiSubmissionManifest(root);
    return rendered.version === targetVersion
      ? []
      : [`openai-submission manifest (rendered): version '${rendered.version}' does not match target '${targetVersion}'`];
  } catch (error) {
    return [`openai-submission manifest (rendered): could not render (${error.message})`];
  }
}

function checkUndeclaredManifests(root) {
  return undeclaredManifests(root).map((rel) => `${rel}: manifest is not declared by any generator (add it to scripts/lib/host-manifests.js)`);
}

function checkParity(root, targetVersion) {
  const errors = [];

  if (!SEMVER_PATTERN.test(targetVersion)) {
    return { ok: false, errors: [`target version '${targetVersion}' is not valid semver (X.Y.Z)`] };
  }

  for (const relPath of MANIFEST_PATHS) {
    let observed;
    try {
      observed = readManifestVersion(root, relPath);
    } catch (e) {
      errors.push(`${relPath}: could not read version (${e.message})`);
      continue;
    }
    if (observed !== targetVersion) {
      errors.push(`${relPath}: version '${observed}' does not match target '${targetVersion}'`);
    }
  }

  errors.push(...checkOpenaiSubmissionManifest(root, targetVersion));
  errors.push(...checkUndeclaredManifests(root));

  if (!readChangelogHeadingVersion(root, targetVersion)) {
    errors.push(`CHANGELOG.md: no '## ${targetVersion} ' release heading found`);
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  MANIFEST_PATHS,
  REGENERATED_RELEASE_DIRS,
  releaseScope,
  CODEX_AGENTS_PAYLOAD_PATH,
  SEMVER_PATTERN,
  checkParity,
};
