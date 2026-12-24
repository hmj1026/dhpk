'use strict';

// Regression guards for the Release workflow's immutable-tag contract:
//   - an existing GitHub Release is preserved on rerun instead of being edited;
//   - empty CHANGELOG notes fail before publication;
//   - notes are streamed via stdin so shell syntax in prose stays inert.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const raw = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
// Pre-publish verification lives in one script shared with the release-PR
// rehearsal; behavioral coverage is tests/release-verify-cli.test.js.
const verifyScript = fs.readFileSync(path.join(ROOT, 'scripts', 'release', 'release-verify.sh'), 'utf8');
const releaseJob = raw.slice(raw.indexOf('\n  release:\n'), raw.indexOf('\n  publish:\n'));
const verifyStepIdx = releaseJob.indexOf('- name: Verify release candidate');

test('release step preserves an existing release instead of editing it', () => {
  const viewIdx = raw.indexOf('gh release view');
  const createIdx = raw.indexOf('gh release create');
  assert.ok(viewIdx !== -1, 'missing "gh release view" existence check');
  assert.ok(createIdx !== -1, 'missing "gh release create"');
  assert.ok(viewIdx < createIdx, '"gh release view" must be checked before "gh release create"');
  assert.ok(!raw.includes('gh release edit'), 'immutable release reruns must not edit existing notes');
});

test('release notes are streamed via stdin, not interpolated inline', () => {
  assert.ok(raw.includes('--notes-file -'), 'missing "--notes-file -" (stdin) usage');
  assert.ok(
    !/--notes\s+"\$\{?NOTES/.test(raw),
    'notes must not be passed inline via --notes "$NOTES" (backticks/$(...) would be shell-expanded)'
  );
});

test('release verification delegates note extraction to the unit-tested extract-notes.sh (see tests/extract-release-notes.test.js for empty/malformed-section coverage)', () => {
  assert.match(verifyScript, /bash scripts\/release\/extract-notes\.sh CHANGELOG\.md "\$version" > "\$notes_file"/);
});

test('the release job runs the shared verification in tag mode and exposes its outputs to publication', () => {
  assert.ok(verifyStepIdx !== -1, 'release job must run the shared release verification step');
  const step = releaseJob.slice(verifyStepIdx, releaseJob.indexOf('- name:', verifyStepIdx + 1));
  assert.match(step, /id:\s*release-verify/);
  assert.match(step, /bash scripts\/release\/release-verify\.sh --mode tag --tag "\$GITHUB_REF_NAME" --out-dir "\$RUNNER_TEMP"/);
  assert.ok(!releaseJob.includes('run-all.js'), 'the suite runs in the evidence-gated jobs, not in the release job');
  for (const [output, key] of [
    ['release_target_commit', 'target_commit'],
    ['release_target_tree', 'target_tree'],
    ['release_verifier_sha256', 'verifier_sha256'],
    ['release_notes_sha256', 'notes_sha256'],
  ]) {
    assert.match(releaseJob, new RegExp(`${output}:\\s*\\$\\{\\{\\s*steps\\.release-verify\\.outputs\\.${key}\\s*\\}\\}`), output);
  }
});

test('release validation emits one run-bound publication bundle from the exact notes file', () => {
  const uploadManifestIdx = raw.indexOf('Upload trusted release artifact manifest');
  const uploadIdx = raw.indexOf('Upload trusted publication bundle');
  const digestUploadIdx = raw.indexOf('Upload trusted publication notes digest');
  const verifierUploadIdx = raw.indexOf('Upload trusted publication bundle verifier');
  const createIdx = raw.indexOf('gh release create');
  assert.ok(uploadManifestIdx > raw.indexOf('- name: Verify release candidate'), 'uploads follow the verification that writes them');
  assert.ok(uploadIdx > uploadManifestIdx, 'publication bundle must be uploaded after the manifest');
  assert.ok(digestUploadIdx > uploadIdx, 'notes digest must be uploaded after the publication bundle');
  assert.ok(verifierUploadIdx > digestUploadIdx, 'portable verifier must be uploaded after the notes digest');
  assert.ok(createIdx > verifierUploadIdx, 'publication bundle must be produced before publication');
  // The script writes exactly the files the upload steps publish.
  for (const name of ['dhpk-release-artifact-manifest.json', 'dhpk-release-publication-bundle.json', 'dhpk-release-publication-notes-digest.json']) {
    assert.ok(verifyScript.includes(`$out_dir/${name}`), `release-verify.sh must write ${name}`);
    assert.ok(releaseJob.includes(`\${{ runner.temp }}/${name}`), `release job must upload ${name}`);
  }
  const bundleIdx = verifyScript.indexOf('node scripts/release/release-publication-bundle.js');
  assert.ok(bundleIdx !== -1, 'missing trusted publication bundle generation');
  const bundleBlock = verifyScript.slice(bundleIdx, verifyScript.indexOf('stage verifier-digest'));
  assert.match(bundleBlock, /--notes-file\s+"\$notes_file"/);
  assert.match(bundleBlock, /--run-id\s+"\$run_id"/);
  assert.match(bundleBlock, /--tag\s+"\$tag"/);
  assert.match(bundleBlock, /--expected-notes-sha256\s+"\$notes_sha256"/);
  assert.match(bundleBlock, /--digest-output\s+"\$digest_file"/);
  assert.match(bundleBlock, /--target-commit\s+"\$target_commit"/);
  assert.match(bundleBlock, /--target-tree\s+"\$target_tree"/);
  assert.match(verifyScript, /verifier="scripts\/release\/verify-publication-bundle\.js"[\s\S]*emit_output verifier_sha256 "\$verifier_sha256"/);
  const uploadBlock = raw.slice(uploadIdx, createIdx);
  assert.match(uploadBlock, /actions\/upload-artifact@[0-9a-f]{40}\s+#\s*v\d+(?:\.\d+)*/);
  assert.match(uploadBlock, /dhpk-release-publication-bundle-\$\{\{\s*github\.run_id\s*\}\}/);
  const digestUploadBlock = raw.slice(digestUploadIdx, verifierUploadIdx);
  assert.match(digestUploadBlock, /dhpk-release-publication-notes-digest-\$\{\{\s*github\.run_id\s*\}\}/);
  const verifierUploadBlock = raw.slice(verifierUploadIdx, createIdx);
  assert.match(verifierUploadBlock, /scripts\/release\/verify-publication-bundle\.js/);
  assert.match(verifierUploadBlock, /dhpk-release-publication-bundle-verifier-\$\{\{\s*github\.run_id\s*\}\}/);
  assert.doesNotMatch(raw, /notes<<EOF/, 'release notes are never passed through multi-line step outputs');
});

test('release publication validates the bundle and streams only its validated note bytes', () => {
  const publishIdx = raw.indexOf('  publish:');
  const nextJobIdx = raw.indexOf('  consumer-verify:', publishIdx);
  const publishBlock = raw.slice(publishIdx, nextJobIdx);
  const validateIdx = publishBlock.indexOf('Validate trusted publication bundle');
  const ghCreateIdx = publishBlock.indexOf('gh release create');
  assert.ok(publishIdx !== -1, 'missing no-checkout publication job');
  assert.ok(validateIdx !== -1, 'publication must validate the trusted bundle');
  assert.ok(ghCreateIdx > validateIdx, 'bundle validation must precede release creation');
  assert.match(publishBlock, /needs:\s*\[release,\s*suite\]/);
  assert.doesNotMatch(publishBlock, /actions\/checkout@/, 'publication consumer must not checkout the repository');
  assert.match(publishBlock, /actions\/download-artifact@[0-9a-f]{40}\s+#\s*v\d+(?:\.\d+)*/);
  assert.match(publishBlock, /dhpk-release-publication-bundle-\$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(publishBlock, /dhpk-release-publication-notes-digest-\$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(publishBlock, /dhpk-release-publication-bundle-verifier-\$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(publishBlock, /VERIFIER_SHA256:\s*\$\{\{\s*needs\.release\.outputs\.release_verifier_sha256\s*\}\}/);
  assert.match(publishBlock, /EXPECTED_NOTES_SHA256:\s*\$\{\{\s*needs\.release\.outputs\.release_notes_sha256\s*\}\}/);
  assert.match(publishBlock, /actual_verifier_sha256="sha256:\$\(sha256sum\s+"\$verifier"/);
  assert.match(publishBlock, /downloaded verifier digest does not match/);
  assert.match(publishBlock, /node\s+"\$verifier"/);
  assert.match(publishBlock, /--bundle\s+"\$bundle"/);
  assert.match(publishBlock, /--expected-run-id\s+"\$GITHUB_RUN_ID"/);
  assert.match(publishBlock, /--expected-tag\s+"\$GITHUB_REF_NAME"/);
  assert.match(publishBlock, /--expected-notes-sha256\s+"\$EXPECTED_NOTES_SHA256"/);
  assert.match(publishBlock, /--expected-notes-digest-file\s+"\$digest"/);
  assert.match(publishBlock, /--expected-target-commit\s+"\$TARGET_COMMIT"/);
  assert.match(publishBlock, /--expected-target-tree\s+"\$TARGET_TREE"/);
  assert.match(publishBlock, /--notes-output\s+"\$validated_notes_file"/);
  assert.match(publishBlock, /--notes-file -\s+<\s+"\$RUNNER_TEMP\/dhpk-release-notes-validated\.txt"/);
  assert.doesNotMatch(publishBlock, /steps\.notes\.outputs\.notes/);
});

test('a release builds, uploads, attaches and downloads no package archive', () => {
  for (const [label, source] of [['release.yml', raw], ['release-verify.sh', verifyScript]]) {
    assert.doesNotMatch(source, /host[- ]packages|on-demand|tar\.gz|\btar -|gh release (?:upload|download)/i, label);
  }
});

// Artifact names of the steps that use `action`, per job. `pattern:` is a download glob.
function artifactNames(workflow, action) {
  return workflow.split(/\n      - /)
    .filter((step) => step.includes(`actions/${action}@`))
    .map((step) => {
      const match = /\n          (?:name|pattern):\s*(.+)/.exec(step);
      assert.ok(match, `${action} step without an artifact name: ${step}`);
      return match[1].trim().replace(/\$\{\{\s*matrix\.\w+\s*\}\}/g, '*');
    });
}

function unuploadedDownloads(workflow) {
  const uploaded = artifactNames(workflow, 'upload-artifact');
  return artifactNames(workflow, 'download-artifact').filter((name) => !uploaded.includes(name));
}

test('every artifact that a job downloads is uploaded by a job', () => {
  assert.ok(artifactNames(raw, 'download-artifact').length >= 5, 'the download steps must be found');
  assert.deepStrictEqual(unuploadedDownloads(raw), []);
  const withoutUpload = raw.replace(/(Upload trusted release artifact manifest\n        uses: )actions\/upload-artifact@/, '$1actions/other@');
  assert.deepStrictEqual(unuploadedDownloads(withoutUpload), ['dhpk-release-artifact-manifest-${{ github.run_id }}']);
});

test('consumer-verify reads the committed package of the tagged commit', () => {
  const job = releaseJobBlock('consumer-verify');
  const checkout = job.split(/\n      - /).find((step) => step.includes('actions/checkout@'));
  assert.ok(checkout, 'consumer-verify must check out the tag');
  assert.doesNotMatch(checkout, /\n\s+ref:/, 'the checkout stays on the pushed tag');
  assert.doesNotMatch(job, /\bdist\//, 'no step writes a package into the checkout');
});

test('release verification proves the tag commit is contained in main', () => {
  assert.ok(verifyScript.includes('git merge-base --is-ancestor "$target_commit" origin/main'), 'missing tag-to-main provenance check');
});

test('release verification checks manifest/changelog parity for the tag version before creating a release', () => {
  assert.match(verifyScript, /node scripts\/ci\/verify-release-parity\.js --version "\$version"/);
  assert.ok(verifyStepIdx !== -1 && raw.indexOf('- name: Verify release candidate') < raw.indexOf('gh release create'));
});

test('release workflow runs the fallback shards under the required Linux bounded runner, as CI does', () => {
  const shards = releaseJobBlock('suite-shards');
  assert.match(shards, /DHPK_BOUNDED_REQUIRE_CGROUP:\s*[\'\"]?1/);
  assert.match(shards, /run-bounded-node-test\.sh\s+node\s+tests\/run-all\.js\s+--shard-index "\$SHARD_INDEX"\s+--shard-count "\$SHARD_COUNT"/);
  assert.match(shards, /SHARD_COUNT="\$\(node -p 'require\("\.\/scripts\/lib\/ci-plan"\)\.FULL_SHARD_COUNT'\)"/);
  assert.match(shards, /DHPK_TEST_EVENT:\s*push/);
  assert.doesNotMatch(shards, /DHPK_TEST_HEAD_SHA/, 'a tag run has no pull request head');
  assert.match(shards, /DHPK_TEST_SOURCE_TREE="\$\(git rev-parse 'HEAD\^\{tree\}'\)"/);
  assert.match(releaseJob, /timeout-minutes:\s*30/);
});

test('the fallback shard budget stays within the generic test runner default', () => {
  const genericRunner = fs.readFileSync(path.join(ROOT, 'scripts', 'ci', 'run-bounded-node-test.sh'), 'utf8');
  assert.match(genericRunner, /TIMEOUT_SECONDS="\$\{TIMEOUT_SECONDS:-900s\}"/);
  assert.doesNotMatch(releaseJobBlock('suite-shards'), /TIMEOUT_SECONDS/);
  assert.match(releaseJobBlock('suite-shards'), /\n    timeout-minutes: 10\n/);
});

// Ubuntu runners do not ship ripgrep, and the isolated skill fixtures delegate
// to the host rg binary. v0.63.0 failed at tag time because only CI installed
// it; both test-running jobs must now share one environment definition.
test('CI test shards and the release rerun share one test environment action and no inline ripgrep install', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const action = fs.readFileSync(path.join(ROOT, '.github', 'actions', 'setup-dhpk-test-env', 'action.yml'), 'utf8');
  const rerunJob = releaseJobBlock('suite-shards');
  const testsStart = ci.indexOf('\n  tests:\n');
  const testsRest = ci.slice(testsStart + 1);
  const nextJob = testsRest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const testsJob = nextJob === -1 ? testsRest : testsRest.slice(0, nextJob + 1);
  assert.ok(testsStart !== -1, 'CI must define the tests matrix');
  for (const [name, job] of [['suite-shards', rerunJob], ['tests', testsJob]]) {
    const actionIdx = job.indexOf('uses: ./.github/actions/setup-dhpk-test-env');
    assert.ok(actionIdx !== -1, `${name} job must use the shared test environment action`);
    assert.ok(job.indexOf('actions/checkout@') < actionIdx, `${name} job must check out before using the local action`);
    assert.ok(actionIdx < job.indexOf('run-bounded-node-test.sh'), `${name} job must set up the environment before tests`);
    assert.doesNotMatch(job, /apt-get install -y ripgrep/, `${name} job must not install ripgrep inline`);
  }
  assert.match(action, /using:\s*['"]?composite/);
  assert.match(action, /- name: Install ripgrep\n[^\n]*\n\s*run: bash scripts\/ci\/install-ripgrep\.sh\b/);
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'ci', 'install-ripgrep.sh'), 'utf8'), /apt-get install -y ripgrep/);
  assert.match(action, /actions\/setup-node@[0-9a-f]{40}/);
  for (const block of action.split(/\n\s*- /).filter((step) => /^\s*(name:[^\n]*\n\s*)?run:/.test(step))) {
    assert.match(block, /shell:\s*bash/, 'composite run steps must declare shell: bash');
  }
});

// The release PR rehearses the tag-only path (release-verify.sh dry-run plus
// the consumer gate) before merge, so publication-shaped failures surface
// while no immutable tag exists yet. It must never gain publish authority.
test('release PRs run a read-only release rehearsal of the tag-only path', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const start = ci.indexOf('\n  release-rehearsal:\n');
  assert.ok(start !== -1, 'ci.yml must define a release-rehearsal job');
  const next = ci.slice(start + 1).search(/\n  [A-Za-z0-9][A-Za-z0-9_-]*:\n/);
  const job = next === -1 ? ci.slice(start) : ci.slice(start, start + 1 + next);
  assert.match(job, /\n    if:\s*github\.base_ref == 'main'\n/);
  assert.match(job, /\n    permissions:\n      contents: read\n(?!      )/);
  assert.match(job, /\n    timeout-minutes: 10\n/);
  assert.match(job, /fetch-depth: 0/);
  assert.ok(job.indexOf('actions/checkout@') < job.indexOf('uses: ./.github/actions/setup-dhpk-test-env'));
  assert.match(job, /bash scripts\/release\/release-verify\.sh --mode dry-run --out-dir "\$RUNNER_TEMP"/);
  assert.doesNotMatch(job, /run-all\.js/, 'the rehearsal relies on the validate job for the full suite');
  assert.doesNotMatch(job, /gh release|git tag|git push|contents: write/);
  const gateIdx = job.indexOf('bin/dhpk harness release --json');
  assert.ok(gateIdx > job.indexOf('release-verify.sh --mode dry-run'), 'consumer rehearsal follows the dry-run that writes the manifest');
  assert.match(job, /DHPK_RELEASE_ARTIFACT_MANIFEST:\s*\$\{\{\s*runner\.temp\s*\}\}\/dhpk-release-artifact-manifest\.json/);
  assert.ok(/PUBLISHED_PENDING[\s\S]{0,240}exit 0/.test(job), 'pending consumer evidence stays green');
  assert.ok(/PUBLISHED_UNHEALTHY\|BLOCKED[\s\S]{0,240}exit 1/.test(job), 'unhealthy or blocked evidence fails the rehearsal');
  assert.ok(/Unexpected consumer rehearsal outcome[\s\S]{0,120}exit 1/.test(job), 'unknown evidence fails closed');
});

test('release consumer jobs invoke the result validators before classifying outcomes', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const rehearsalStart = ci.indexOf('\n  release-rehearsal:\n');
  const rehearsalRest = ci.slice(rehearsalStart + 1);
  const rehearsalNext = rehearsalRest.slice(1).search(/\n  [A-Za-z0-9][A-Za-z0-9_-]*:\n/);
  const rehearsalJob = rehearsalNext === -1 ? rehearsalRest : rehearsalRest.slice(0, rehearsalNext + 1);
  const verifyStart = raw.indexOf('consumer-verify:');
  const verifyEnd = raw.indexOf('sync-develop:', verifyStart);
  const consumerJob = raw.slice(verifyStart, verifyEnd);

  for (const [name, job] of [['release rehearsal', rehearsalJob], ['post-publish verification', consumerJob]]) {
    const invocationIdx = job.indexOf('bin/dhpk harness release --json');
    const validatorIdx = job.indexOf('node scripts/release/validate-harness-result.js', invocationIdx);
    const classifyIdx = job.indexOf('case "$outcome" in', validatorIdx);
    assert.ok(invocationIdx !== -1, `${name} must run the public release facade`);
    assert.ok(validatorIdx > invocationIdx, `${name} must run the shared result validator after invoking the facade`);
    assert.ok(classifyIdx > validatorIdx, `${name} must classify outcomes after validating the result`);
  }
});

test('release consumer jobs classify validated current and legacy results with the intended exit status', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const rehearsalStart = ci.indexOf('\n  release-rehearsal:\n');
  const rehearsalRest = ci.slice(rehearsalStart + 1);
  const rehearsalNext = rehearsalRest.slice(1).search(/\n  [A-Za-z0-9][A-Za-z0-9_-]*:\n/);
  const rehearsalJob = rehearsalNext === -1 ? rehearsalRest : rehearsalRest.slice(0, rehearsalNext + 1);
  const verifyStart = raw.indexOf('consumer-verify:');
  const verifyEnd = raw.indexOf('sync-develop:', verifyStart);
  const jobs = [rehearsalJob, raw.slice(verifyStart, verifyEnd)];
  const scenarios = [
    { outcome: 'COMPLETE', probeExit: '0', legacyReport: '0', expectedStatus: 0 },
    { outcome: 'COMPLETE', probeExit: '1', legacyReport: '0', expectedStatus: 1 },
    { outcome: 'PUBLISHED_PENDING', probeExit: '2', legacyReport: '1', expectedStatus: 0 },
    { outcome: 'PUBLISHED_PENDING', probeExit: '2', legacyReport: '0', expectedStatus: 1 },
    { outcome: 'PUBLISHED_PENDING', probeExit: '0', legacyReport: '1', expectedStatus: 1 },
    { outcome: 'PUBLISHED_UNHEALTHY', probeExit: '1', legacyReport: '0', expectedStatus: 1 },
    { outcome: 'BLOCKED', probeExit: '1', legacyReport: '0', expectedStatus: 1 },
    { outcome: 'UNEXPECTED', probeExit: '2', legacyReport: '0', expectedStatus: 1 },
  ];

  for (const job of jobs) {
    const invocationIdx = job.indexOf('bin/dhpk harness release --json');
    const caseIdx = job.indexOf('case "$outcome" in', invocationIdx);
    const caseEnd = job.indexOf('\n          esac', caseIdx);
    assert.ok(caseIdx > invocationIdx, 'release workflow must classify after invoking the facade');
    assert.ok(caseEnd > caseIdx, 'release outcome handler must close its case statement');
    const caseScript = job.slice(caseIdx, caseEnd + '\n          esac'.length).replace(/^          /gm, '');

    for (const scenario of scenarios) {
      const checked = spawnSync('bash', ['-c', caseScript], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          outcome: scenario.outcome,
          probe_exit: scenario.probeExit,
          legacy_report: scenario.legacyReport,
        },
      });
      assert.strictEqual(checked.status, scenario.expectedStatus, checked.stderr);
    }
  }
});

test('release workflow validators enforce current verdict and process exit consistency', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const rehearsalStart = ci.indexOf('\n  release-rehearsal:\n');
  const rehearsalRest = ci.slice(rehearsalStart + 1);
  const rehearsalNext = rehearsalRest.slice(1).search(/\n  [A-Za-z0-9][A-Za-z0-9_-]*:\n/);
  const rehearsalJob = rehearsalNext === -1 ? rehearsalRest : rehearsalRest.slice(0, rehearsalNext + 1);
  const verifyStart = raw.indexOf('consumer-verify:');
  const verifyEnd = raw.indexOf('sync-develop:', verifyStart);
  const jobs = [rehearsalJob, raw.slice(verifyStart, verifyEnd)];
  const validatorPath = path.join(ROOT, 'scripts', 'release', 'validate-harness-result.js');
  const scenarios = [
    {
      result: {
        schema: 'dhpk.harness.result.v2', outcome: 'COMPLETE', exitCode: 0,
        acceptance: { verdict: 'PASS', requiredChecks: [{}], excludedChecks: [] },
      },
      actualExit: 0,
      expectedStatus: 0,
      expectedOutput: 'CURRENT',
    },
    {
      result: {
        schema: 'dhpk.harness.result.v2', outcome: 'PUBLISHED_UNHEALTHY', exitCode: 1,
        acceptance: { verdict: 'PASS', requiredChecks: [{}], excludedChecks: [] },
      },
      actualExit: 1,
      expectedStatus: 0,
      expectedOutput: 'CURRENT',
    },
    {
      result: {
        schema: 'dhpk.harness.result.v2', outcome: 'BLOCKED', exitCode: 1,
        acceptance: { verdict: 'BLOCKED', requiredChecks: [{}], excludedChecks: [] },
      },
      actualExit: 1,
      expectedStatus: 0,
      expectedOutput: 'CURRENT',
    },
    {
      result: {
        schema: 'dhpk.harness.result.v2', outcome: 'COMPLETE', exitCode: 0,
        acceptance: { verdict: 'BLOCKED', requiredChecks: [{}], excludedChecks: [] },
      },
      actualExit: 0,
      expectedStatus: 1,
      expectedOutput: '',
    },
    {
      result: {
        schema: 'dhpk.harness.result.v2', outcome: 'PUBLISHED_UNHEALTHY', exitCode: 1,
        acceptance: { verdict: 'FAIL', requiredChecks: [{}], excludedChecks: [] },
      },
      actualExit: 1,
      expectedStatus: 0,
      expectedOutput: 'CURRENT',
    },
    {
      result: {
        schema: 'dhpk.harness.result.v2', outcome: 'BLOCKED', exitCode: 1,
        acceptance: { verdict: 'BLOCKED', requiredChecks: [{}], excludedChecks: [] },
      },
      actualExit: 0,
      expectedStatus: 1,
      expectedOutput: '',
    },
    {
      result: { schema: 'dhpk.harness.result.v2', outcome: 'BLOCKED', exitCode: 1 },
      actualExit: 1,
      expectedStatus: 1,
      expectedOutput: '',
    },
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-workflow-contract-'));
  const resultFile = path.join(root, 'result.json');

  try {
    for (const job of jobs) {
      assert.ok(job.includes('node scripts/release/validate-harness-result.js'), 'both workflows must use the shared current-result validator');
    }
    for (const scenario of scenarios) {
      fs.writeFileSync(resultFile, JSON.stringify(scenario.result));
      const checked = spawnSync(process.execPath, [validatorPath, resultFile, String(scenario.actualExit)], {
        encoding: 'utf8',
      });
      assert.strictEqual(checked.status, scenario.expectedStatus, checked.stderr);
      assert.strictEqual(checked.stdout.trim(), scenario.expectedOutput);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('release workflow validators keep schema-v1 pending evidence on the legacy path', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const rehearsalStart = ci.indexOf('\n  release-rehearsal:\n');
  const rehearsalRest = ci.slice(rehearsalStart + 1);
  const rehearsalNext = rehearsalRest.slice(1).search(/\n  [A-Za-z0-9][A-Za-z0-9_-]*:\n/);
  const rehearsalJob = rehearsalNext === -1 ? rehearsalRest : rehearsalRest.slice(0, rehearsalNext + 1);
  const verifyStart = raw.indexOf('consumer-verify:');
  const verifyEnd = raw.indexOf('sync-develop:', verifyStart);
  const jobs = [rehearsalJob, raw.slice(verifyStart, verifyEnd)];
  const validatorPath = path.join(ROOT, 'scripts', 'release', 'validate-harness-result.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-workflow-legacy-'));
  const resultFile = path.join(root, 'result.json');

  try {
    fs.writeFileSync(resultFile, JSON.stringify({
      schema: 'dhpk.harness.result.v1',
      outcome: 'PUBLISHED_PENDING',
      exitCode: 2,
    }));
    for (const job of jobs) {
      assert.ok(job.includes('node scripts/release/validate-harness-result.js'), 'both workflows must use the legacy-compatible validator');
    }
    const checked = spawnSync(process.execPath, [validatorPath, resultFile, '2'], { encoding: 'utf8' });
    assert.strictEqual(checked.status, 0, checked.stderr);
    assert.strictEqual(checked.stdout.trim(), 'LEGACY');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('post-publish summary reports selected acceptance checks separately from observations', () => {
  const verifyStart = raw.indexOf('consumer-verify:');
  const verifyEnd = raw.indexOf('sync-develop:', verifyStart);
  const consumerJob = raw.slice(verifyStart, verifyEnd);
  const summaryStart = consumerJob.indexOf('echo "## Consumer verification');
  const summaryEnd = consumerJob.indexOf('} >> "$GITHUB_STEP_SUMMARY"', summaryStart);
  const summary = consumerJob.slice(summaryStart, summaryEnd);

  assert.ok(summaryStart !== -1 && summaryEnd > summaryStart, 'consumer verification summary must be bounded');
  assert.match(summary, /acceptance[\s\S]{0,120}requiredChecks/i, 'summary must report the selected required-check scope');
  assert.match(summary, /surfaceResults/, 'summary must preserve raw observation rows');
  assert.doesNotMatch(summary, /all seven consumer rows are PASS/i, 'readiness does not require every runtime observation to pass');
});

test('CI preserves the required Validate harness assets check as the shard aggregate', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const start = ci.indexOf('\n  validate:\n');
  assert.ok(start !== -1, 'ci.yml must keep the validate job id for required-check compatibility');
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const job = next === -1 ? rest : rest.slice(0, next + 1);
  assert.match(job, /name: Validate harness assets/);
  const needs = job.match(/needs:\s*\[([^\]]+)\]/);
  assert.ok(needs, 'validate aggregate must declare its upstream jobs');
  for (const required of ['plan', 'preflight', 'tests']) assert.ok(needs[1].split(',').map((value) => value.trim()).includes(required), `validate aggregate must depend on ${required}`);
  assert.match(job, /if:\s*always\(\)/);
  assert.match(job, /verifyCiResults\(plan,/, 'aggregate must validate the plan-bound result set');
  assert.match(job, /fs\.readFileSync/, 'aggregate must read the complete artifact plan');
  assert.doesNotMatch(job, /process\.env\.PLAN|needs\.plan\.outputs\.plan/);
  assert.match(job, /node scripts\/ci\/verify-test-shards\.js/);
});

// The develop ruleset requires the "Validate harness assets" check on any
// commit pushed to develop. CI only runs on pull requests, so the release
// merge commit on main never carries it; this release job reports the check
// on the tag commit, and sync-develop waits for it before pushing.
function releaseJobBlock(jobKey) {
  const start = raw.indexOf('\n  ' + jobKey + ':\n');
  assert.ok(start !== -1, 'missing release job ' + jobKey);
  const rest = raw.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 2);
}

test('release reports the develop-required "Validate harness assets" check only from a successful release and publish', () => {
  const job = releaseJobBlock('release-check');
  assert.match(job, /\n    name: Validate harness assets\n/);
  const needs = job.match(/needs:\s*\[([^\]]+)\]/);
  assert.ok(needs, 'release-check must declare its upstream jobs');
  assert.deepStrictEqual(needs[1].split(',').map((value) => value.trim()).sort(), ['publish', 'release']);
  assert.match(job, /\n    if: always\(\)\n/, 'release-check must run even when an upstream job fails, so it never reports a skipped check');
  assert.match(job, /RELEASE_RESULT:\s*\$\{\{\s*needs\.release\.result\s*\}\}/);
  assert.match(job, /PUBLISH_RESULT:\s*\$\{\{\s*needs\.publish\.result\s*\}\}/);
  assert.doesNotMatch(job, /actions\/checkout/, 'release-check needs no repository checkout');
});

test('sync-develop waits for the release-check job before pushing develop', () => {
  const job = releaseJobBlock('sync-develop');
  const needs = job.match(/needs:\s*\[([^\]]+)\]/);
  assert.ok(needs, 'sync-develop must declare its upstream jobs');
  assert.ok(needs[1].split(',').map((value) => value.trim()).includes('release-check'));
});

test('release-check rejects any upstream result other than success', () => {
  const job = releaseJobBlock('release-check');
  const script = job.slice(job.indexOf('run: |') + 'run: |'.length)
    .split('\n').filter((line) => line.startsWith('          ')).map((line) => line.slice(10)).join('\n');
  for (const [release, publish, status] of [
    ['success', 'success', 0], ['failure', 'skipped', 1], ['success', 'failure', 1],
    ['cancelled', 'skipped', 1], ['success', 'skipped', 1],
  ]) {
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, RELEASE_RESULT: release, PUBLISH_RESULT: publish },
    });
    assert.strictEqual(result.status, status, release + '/' + publish + ' must exit ' + status + '; stderr: ' + result.stderr);
  }
});

const { simulate } = require('./_lib/release-job-graph');

const ACCEPTED_EVIDENCE = { evidence: { result: 'success', accepted: 'true' }, shards: 'success', verify: 'success' };
const REJECTED_EVIDENCE = { ...ACCEPTED_EVIDENCE, evidence: { result: 'success', accepted: '' } };
const PUBLISHED = { release: 'success', suite: 'success', publish: 'success', 'consumer-verify': 'success', 'sync-develop': 'success', 'release-check': 'success' };
const BLOCKED = { publish: 'skipped', 'consumer-verify': 'skipped', 'sync-develop': 'skipped', 'release-check': 'failure' };

test('accepted evidence skips the shards and still publishes, verifies the consumer and syncs develop', () => {
  assert.deepStrictEqual(simulate(raw, ACCEPTED_EVIDENCE), { evidence: 'success', 'suite-shards': 'skipped', ...PUBLISHED });
});

test('rejected evidence publishes only after every fallback shard and the shard evidence pass', () => {
  assert.deepStrictEqual(simulate(raw, REJECTED_EVIDENCE), { evidence: 'success', 'suite-shards': 'success', ...PUBLISHED });
});

test('publication is blocked and release-check fails when a shard fails, is cancelled or its report is missing', () => {
  for (const [label, behavior] of [
    ['a failed shard', { ...REJECTED_EVIDENCE, shards: 'failure' }],
    ['a cancelled shard', { ...REJECTED_EVIDENCE, shards: 'cancelled' }],
    ['a missing or failing report', { ...REJECTED_EVIDENCE, verify: 'failure' }],
  ]) {
    const results = simulate(raw, behavior);
    assert.strictEqual(results.suite, 'failure', label);
    assert.deepStrictEqual({ publish: results.publish, 'consumer-verify': results['consumer-verify'], 'sync-develop': results['sync-develop'], 'release-check': results['release-check'] }, BLOCKED, label);
  }
});

test('publication is blocked when the evidence job itself fails, so the shards are skipped and the suite fails closed', () => {
  const results = simulate(raw, { ...ACCEPTED_EVIDENCE, evidence: { result: 'failure', accepted: '' } });
  assert.deepStrictEqual({ shards: results['suite-shards'], suite: results.suite, publish: results.publish, check: results['release-check'] },
    { shards: 'skipped', suite: 'failure', publish: 'skipped', check: 'failure' });
});

test('the graph model detects the skipped-ancestor trap: without the explicit publish condition accepted evidence publishes nothing', () => {
  const withoutCondition = raw.replace(/\n    if: \$\{\{ !cancelled\(\) && needs\.release\.result == 'success' && needs\.suite\.result == 'success' \}\}/, '');
  assert.notStrictEqual(withoutCondition, raw, 'the publish condition must be written in this form');
  assert.strictEqual(simulate(withoutCondition, ACCEPTED_EVIDENCE).publish, 'skipped');
});

test('the evidence job writes the shard list before the checker and treats only a rejection as normal', () => {
  const job = releaseJobBlock('evidence');
  assert.match(job, /permissions:\n      contents: read\n      actions: read\n      pull-requests: read\n/);
  assert.ok(job.indexOf('shards=') !== -1 && job.indexOf('shards=') < job.indexOf('full-suite-evidence.js'), 'the shard list must exist before the checker can fail');
  assert.match(job, /node scripts\/release\/full-suite-evidence\.js --repo "\$REPO" --commit "\$COMMIT" --github-output "\$GITHUB_OUTPUT" --summary "\$GITHUB_STEP_SUMMARY" \|\| \[ \$\? -eq 1 \]/);
  assert.match(job, /accepted: \$\{\{ steps\.evidence\.outputs\.accepted \}\}/);
  assert.doesNotMatch(job, /contents: write|pull-requests: write/);
});

test('the fallback shards run only without accepted evidence, with read-only contents', () => {
  const job = releaseJobBlock('suite-shards');
  assert.match(job, /\n    needs: evidence\n/);
  assert.match(job, /\n    if: needs\.evidence\.outputs\.accepted != 'true'\n/);
  assert.match(job, /\n    permissions:\n      contents: read\n(?!      )/);
  assert.match(job, /fail-fast:\s*false/);
  assert.match(job, /shard: \$\{\{ fromJSON\(needs\.evidence\.outputs\.shards\) \}\}/);
});

test('the suite job needs the reports only when the evidence was not accepted, and says to re-run all jobs', () => {
  const job = releaseJobBlock('suite');
  assert.match(job, /\n    needs: \[evidence, suite-shards\]\n    if: always\(\)\n/);
  assert.match(job, /\n    permissions:\n      contents: read\n(?!      )/);
  assert.match(job, /node scripts\/ci\/verify-test-shards\.js[^\n]*--release/);
  assert.match(job, /--tree "\$\(git rev-parse 'HEAD\^\{tree\}'\)"/);
  assert.ok(!/--head-sha/.test(job), 'a tag run has no pull request head');
  assert.match(job, /re-run all jobs/i);
  const later = job.slice(job.indexOf('\n      - uses: actions/checkout'));
  for (const step of later.split('\n      - ').slice(1)) assert.match(step, /if: needs\.evidence\.outputs\.accepted != 'true'/, step.split('\n')[0]);
});

test('a post-publish consumer-verify job runs the full harness release probe and reports via the job summary, never editing the release', () => {
  assert.ok(raw.includes('consumer-verify:'), 'missing consumer-verify job');
  assert.ok(raw.includes('bin/dhpk harness release'), 'consumer-verify must run the public release facade');
  assert.ok(raw.includes('surfaceResults'), 'consumer-verify must report all consumer surface rows');
  assert.ok(raw.includes('GITHUB_STEP_SUMMARY'), 'consumer-verify must report via the job summary');
  assert.ok(!raw.includes('gh release edit'), 'consumer-verify must never edit the immutable release');
});

test('sync-develop delegates reconciliation to the tested sync-develop.sh writer', () => {
  const syncIdx = raw.indexOf('sync-develop:');
  assert.ok(syncIdx !== -1, 'missing sync-develop job');
  const syncBlock = raw.slice(syncIdx);
  assert.ok(syncBlock.includes('scripts/release/sync-develop.sh'), 'sync-develop must call scripts/release/sync-develop.sh');
  assert.ok(!syncBlock.includes('reset --hard'), 'sync-develop must never reset');
  assert.ok(!/\bgit\s+push\s+-f\b/.test(syncBlock), 'workflow must not use git push -f');
  assert.ok(
    !/\bgit\s+push\s+--force(?!-with-lease)\b/.test(syncBlock),
    'workflow must not use bare git push --force; idle align belongs in sync-develop.sh as --force-with-lease',
  );
});

test('sync-develop receives the merged release PR head SHA before idle alignment', () => {
  const releaseJob = raw.slice(raw.indexOf('  release:'), raw.indexOf('  consumer-verify:'));
  const syncJob = raw.slice(raw.indexOf('  sync-develop:'));
  assert.match(releaseJob, /outputs:/, 'release job must expose a sync baseline');
  assert.match(releaseJob, /pull-requests:\s*read/, 'release job needs pull-request read permission for head lookup');
  assert.match(releaseJob, /headRefOid/, 'release job must resolve the merged PR head SHA');
  assert.match(releaseJob, /--base main --head develop/, 'release job must resolve the direct develop-to-main release PR');
  assert.match(releaseJob, /release_pr_head_sha/, 'release job output must be named');
  assert.match(syncJob, /DHPK_RELEASE_EXPECTED_DEVELOP_SHA:\s*\$\{\{\s*needs\.release\.outputs\.release_pr_head_sha\s*\}\}/, 'sync job must pass the release PR head SHA');
});

test('release PR head lookup dereferences the pushed tag before matching mergeCommit', () => {
  const resolveIdx = raw.indexOf('Resolve merged release PR head');
  const parityIdx = raw.indexOf('Verify release parity');
  const resolveBlock = raw.slice(resolveIdx, parityIdx);
  assert.match(resolveBlock, /git rev-list -n 1 "\$GITHUB_REF_NAME"/, 'annotated tags must be dereferenced to a commit');
  assert.match(resolveBlock, /MERGE_SHA="\$merge_sha" node -e/, 'tag commit must bind the PR lookup input');
});

test('consumer-verify never deletes, moves, or force-updates the tag or release on a CONSUMER failure', () => {
  const verifyIdx = raw.indexOf('consumer-verify:');
  const nextJobIdx = raw.indexOf('sync-develop:');
  const consumerBlock = raw.slice(verifyIdx, nextJobIdx);
  assert.ok(!consumerBlock.includes('tag -d'), 'must never delete a local tag');
  assert.ok(!consumerBlock.includes('push --delete'), 'must never delete the remote tag');
  assert.ok(!consumerBlock.includes('gh release delete'), 'must never delete the GitHub release');
  assert.ok(!consumerBlock.includes('gh release edit'), 'must never edit the immutable release');
});

test('consumer-verify installs the real claude CLI so the supported Claude check runs for real, not perpetually UNAVAILABLE', () => {
  const verifyIdx = raw.indexOf('consumer-verify:');
  const nextJobIdx = raw.indexOf('sync-develop:');
  const consumerBlock = raw.slice(verifyIdx, nextJobIdx);
  assert.match(consumerBlock, /actions\/checkout@[0-9a-f]{40}[\s\S]{0,160}fetch-depth: 0/, 'consumer verification needs full git history for ancestry checks');
  const installIdx = consumerBlock.indexOf('@anthropic-ai/claude-code');
  const gateInvocationIdx = consumerBlock.indexOf('bin/dhpk harness release');
  assert.ok(installIdx !== -1, 'missing claude CLI install step');
  assert.ok(gateInvocationIdx !== -1, 'missing harness release invocation');
  assert.ok(installIdx < gateInvocationIdx, 'claude CLI must be installed before the harness release probe runs');
});

test('CI and release install the exact Claude CLI version from one shared pin source', () => {
  const pinPath = 'scripts/ci/claude-code-cli-version.txt';
  const absolutePinPath = path.join(ROOT, pinPath);
  const issues = [];
  let pinnedVersion = null;

  if (!fs.existsSync(absolutePinPath)) {
    issues.push(`missing shared Claude CLI version pin source: ${pinPath}`);
  } else {
    pinnedVersion = fs.readFileSync(absolutePinPath, 'utf8').trim();
    if (!/^\d+\.\d+\.\d+$/.test(pinnedVersion)) {
      issues.push(`${pinPath} must contain one exact numeric semver`);
    }
    if (pinnedVersion !== '2.1.334') {
      issues.push(`${pinPath} must pin the observed current registry version 2.1.334`);
    }
  }

  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedPinPath = escapeRegExp(pinPath);
  const readPin = `(?:cat\\s+${escapedPinPath}|<\\s*${escapedPinPath})`;
  const workflows = [
    ['CI', fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')],
    ['release', raw],
  ];

  for (const [name, workflow] of workflows) {
    const installStart = workflow.indexOf('- name: Install claude CLI');
    if (installStart === -1) {
      issues.push(`${name} workflow is missing the Claude CLI install step`);
      continue;
    }
    const nextStep = workflow.indexOf('\n      - ', installStart + 1);
    const installBlock = workflow.slice(installStart, nextStep === -1 ? workflow.length : nextStep);
    const readsPin = new RegExp(readPin).test(installBlock);
    const directlyConsumesPin = new RegExp(
      `@anthropic-ai/claude-code@\\$\\(\\s*${readPin}\\s*\\)`,
    ).test(installBlock);
    const variableAssignment = installBlock.match(
      new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*['\"]?\\$\\(\\s*${readPin}\\s*\\)['\"]?\\s*(?:\\n|$)`),
    );
    const variableConsumesPin = variableAssignment
      ? new RegExp(`@anthropic-ai/claude-code@(?:\\$\\{${variableAssignment[1]}\\}|\\$${variableAssignment[1]}\\b)`).test(installBlock)
      : false;
    if (!readsPin || (!directlyConsumesPin && !variableConsumesPin)) {
      issues.push(`${name} workflow must install @anthropic-ai/claude-code using the exact version read from ${pinPath}`);
    }
    if (!/continue-on-error:\s*true/.test(installBlock)) {
      issues.push(`${name} workflow must keep Claude CLI installation non-blocking`);
    }
  }

  assert.deepStrictEqual(issues, [], issues.join('\n'));
});

test('consumer-verify keeps pending evidence green but fails unhealthy or blocked outcomes', () => {
  const verifyIdx = raw.indexOf('consumer-verify:');
  const nextJobIdx = raw.indexOf('sync-develop:');
  const consumerBlock = raw.slice(verifyIdx, nextJobIdx);
  const pendingIdx = consumerBlock.indexOf('PUBLISHED_PENDING');
  const unhealthyIdx = consumerBlock.indexOf('PUBLISHED_UNHEALTHY');
  const blockedIdx = consumerBlock.indexOf('BLOCKED');
  assert.ok(pendingIdx !== -1, 'pending consumer evidence must be classified explicitly');
  assert.ok(unhealthyIdx !== -1, 'unhealthy consumer evidence must remain a failing outcome');
  assert.ok(blockedIdx !== -1, 'blocked consumer evidence must remain a failing outcome');
  assert.ok(/PUBLISHED_PENDING[\s\S]{0,240}exit 0/.test(consumerBlock), 'pending evidence must not fail the workflow job');
  assert.ok(/PUBLISHED_UNHEALTHY[\s\S]{0,240}exit 1/.test(consumerBlock), 'unhealthy evidence must fail the workflow job');
  assert.ok(/BLOCKED[\s\S]{0,240}exit 1/.test(consumerBlock), 'blocked evidence must fail the workflow job');
  assert.ok(/Unexpected consumer verification outcome[\s\S]{0,120}exit 1/.test(consumerBlock), 'unknown evidence must fail closed');
});

test('release preflight classifies UNAVAILABLE outcome as non-blocking on standard runner', () => {
  const preflightIdx = verifyScript.indexOf('stage preflight');
  assert.ok(preflightIdx !== -1, 'missing harness facade preflight stage');
  const preflightBlock = verifyScript.slice(preflightIdx, verifyScript.indexOf('stage packages'));
  assert.ok(preflightBlock.includes('bin/dhpk harness preflight --json'));
  assert.ok(preflightBlock.includes('UNAVAILABLE'), 'preflight stage must explicitly handle UNAVAILABLE outcome');
  assert.ok(preflightBlock.includes('BLOCKED'), 'preflight stage must explicitly handle BLOCKED outcome');
  assert.ok(preflightBlock.includes('preflight_exit'), 'preflight stage must capture exit code');
});



// Consolidated source suite: git-flow-governance (tests/git-flow-governance.test.js).
{
  // Consolidated coverage for the four git-flow-release-governance requirements
  // (openspec/specs/git-flow-release-governance/spec.md).
  // Each property is implemented at a specific layer; this file asserts all
  // four together for traceability rather than re-testing each in isolation
  // (see the referenced test files for the detailed unit coverage).

  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');

  const ROOT = path.join(__dirname, '..');
  const CLI = path.join(ROOT, 'scripts', 'release', 'prepare-release.js');
  const releaseYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  // The tag job delegates its pre-publish verification to release-verify.sh.
  const releaseVerify = fs.readFileSync(path.join(ROOT, 'scripts', 'release', 'release-verify.sh'), 'utf8');
  const releaseRunner = fs.readFileSync(path.join(ROOT, 'skills', 'release-creator', 'scripts', 'release-runner.sh'), 'utf8');
  const publishGate = fs.readFileSync(path.join(ROOT, 'scripts', 'release', 'publish-gate.js'), 'utf8');

  test('release-branch origin: prepare-release.js refuses off develop (see prepare-release-cli.test.js for the behavioral test)', () => {
    const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-prepare-release-branch-')));
    const repo = path.join(temporaryRoot, 'repo');

    function git(args) {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
      return result.stdout.trim();
    }

    function snapshotTree(directory, relative = '') {
      const entries = fs.readdirSync(directory).filter((name) => !(relative === '' && name === '.git')).sort();
      return entries.flatMap((name) => {
        const target = path.join(directory, name);
        const targetRelative = relative ? `${relative}/${name}` : name;
        const stat = fs.lstatSync(target);
        const mode = stat.mode & 0o777;
        if (stat.isSymbolicLink()) return [[targetRelative, 'symlink', mode, fs.readlinkSync(target)]];
        if (stat.isDirectory()) return [[targetRelative, 'directory', mode], ...snapshotTree(target, targetRelative)];
        if (stat.isFile()) {
          const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(target)).digest('hex');
          return [[targetRelative, 'file', mode, digest]];
        }
        return [[targetRelative, 'other', mode]];
      });
    }

    try {
      const clone = spawnSync('git', ['clone', '--quiet', '--no-hardlinks', ROOT, repo], {
        cwd: temporaryRoot,
        encoding: 'utf8',
      });
      assert.strictEqual(clone.status, 0, `could not create the committed release fixture: ${clone.stderr}`);
      git(['checkout', '--quiet', '-b', 'feature-test']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      fs.writeFileSync(
        path.join(repo, 'changelog.d', 'feat.branch-guard.md'),
        'scope: test\nnote: Exercise the feature-branch release guard.\n',
      );
      git(['add', 'changelog.d/feat.branch-guard.md']);
      git(['commit', '--quiet', '-m', 'fixture: add a valid release note']);
      assert.strictEqual(git(['rev-parse', '--abbrev-ref', 'HEAD']), 'feature-test');

      const before = snapshotTree(repo);
      const result = spawnSync(process.execPath, [
        CLI,
        '--repo-root', repo,
        'write',
        '--version', '1.1.0',
        '--date', '2026-09-30',
        '--summary', 'Feature branch guard fixture',
      ], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, DHPK_RELEASE_TARGET_BRANCH: 'develop' },
      });

      assert.strictEqual(
        result.status,
        1,
        `feature branch must be rejected with exit 1; got ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
      assert.match(result.stderr, /must run on 'develop'/);
      assert.match(result.stderr, /current: 'feature-test'/);
      assert.deepStrictEqual(snapshotTree(repo), before, 'branch rejection must leave every fixture file unchanged');
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  test('prohibited automatic actions: release-runner.sh prepare never tags, publish-gate.js never merges or tags', () => {
    const res = spawnSync('bash', ['-c', String.raw`sed -n '/^    prepare)/,/^        ;;/p'`], { input: releaseRunner, encoding: 'utf8' });
    const prepareBlock = res.stdout;
    assert.ok(!prepareBlock.includes('git tag'), 'prepare phase must never create a tag');
    assert.ok(!prepareBlock.includes('merge'), 'prepare phase must never merge a PR');
    assert.ok(!publishGate.includes('git tag'), 'publish-gate must never create a tag itself');
    assert.ok(!publishGate.includes('gh pr merge'), 'publish-gate must never merge a PR itself');
  });

}

run('release-workflow');
