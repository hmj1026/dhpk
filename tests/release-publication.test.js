'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkPublicPlugin } = require('./_lib/public-plugin-conformance');
const {
  SCHEMA,
  PRODUCER,
  buildTrustedPublicationBundle,
  buildTrustedPublicationNotesDigest,
  digestBytes,
  digestJson,
  validateTrustedPublicationBundle,
} = require('../scripts/lib/release-publication-bundle');
const { checkDirectoryPlugin, checkDirectoryPluginReport, runClaudeValidate } = require('../scripts/lib/publication-conformance');

// --- release publication bundle ---

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'release', 'release-publication-bundle.js');
const IDENTITY = Object.freeze({
  runId: '550-run-123',
  tag: 'v0.62.0',
  version: '0.62.0',
  targetCommit: 'a'.repeat(40),
  targetTree: 'b'.repeat(40),
});

function validNotes() {
  return Buffer.from('**feat(release)** — Preserve `$(literal)` and Unicode 測試.\n', 'utf8');
}

function validBundle(overrides = {}) {
  return buildTrustedPublicationBundle({
    ...IDENTITY,
    notesBytes: validNotes(),
    expectedNotesSha256: digestBytes(validNotes()),
    ...overrides,
  });
}

function validate(bundle, overrides = {}) {
  return validateTrustedPublicationBundle(bundle, {
    expectedRunId: IDENTITY.runId,
    expectedTag: IDENTITY.tag,
    expectedVersion: IDENTITY.version,
    expectedTargetCommit: IDENTITY.targetCommit,
    expectedTargetTree: IDENTITY.targetTree,
    expectedNotesSha256: digestBytes(validNotes()),
    ...Object.fromEntries(Object.entries(overrides).map(([key, value]) => [`expected${key[0].toUpperCase()}${key.slice(1)}`, value])),
  });
}

function refingerprint(bundle) {
  const { bundleFingerprint: _ignored, ...withoutFingerprint } = bundle;
  bundle.bundleFingerprint = digestJson(withoutFingerprint);
  return bundle;
}

test('trusted publication bundle preserves exact release-note bytes and validates without a checkout', () => {
  const notesBytes = validNotes();
  const bundle = validBundle({ notesBytes });

  assert.strictEqual(bundle.schema, SCHEMA);
  assert.deepStrictEqual(bundle.producer, { id: PRODUCER, trust: 'same-release-workflow' });
  assert.strictEqual(bundle.publication.tag, IDENTITY.tag);
  assert.strictEqual(bundle.publication.version, IDENTITY.version);
  assert.strictEqual(bundle.publication.title, IDENTITY.tag);
  assert.strictEqual(bundle.publication.notes.encoding, 'base64');
  assert.deepStrictEqual(Buffer.from(bundle.publication.notes.data, 'base64'), notesBytes);
  assert.ok(bundle.publication.notes.sha256.startsWith('sha256:'));
  assert.ok(bundle.bundleFingerprint.startsWith('sha256:'));

  const checked = validate(bundle);
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
});

test('trusted publication bundle rejects missing, malformed, stale, and foreign identity', () => {
  const cases = [
    ['missing run id', (bundle) => { delete bundle.runId; }],
    ['wrong producer', (bundle) => { bundle.producer.id = 'generic-cache'; }],
    ['wrong tag', (bundle) => { bundle.publication.tag = 'v9.9.9'; }],
    ['wrong version', (bundle) => { bundle.publication.version = '9.9.9'; }],
    ['wrong commit', (bundle) => { bundle.publication.target.commit = 'c'.repeat(40); }],
    ['wrong tree', (bundle) => { bundle.publication.target.tree = 'd'.repeat(40); }],
    ['wrong workflow run', null],
  ];

  for (const [label, mutate] of cases) {
    const bundle = validBundle();
    if (mutate) mutate(bundle);
    const checked = validate(bundle, label === 'wrong workflow run' ? { runId: 'foreign-run' } : {});
    assert.strictEqual(checked.ok, false, `${label} unexpectedly validated`);
    assert.ok(checked.errors.length > 0, `${label} should explain rejection`);
  }
});

test('trusted publication bundle rejects tampered notes, metadata, and fingerprint', () => {
  const mutations = [
    (bundle) => { bundle.publication.notes.data = Buffer.from('tampered', 'utf8').toString('base64'); },
    (bundle) => { bundle.publication.notes.sha256 = 'sha256:' + '0'.repeat(64); },
    (bundle) => { bundle.publication.title = 'wrong-title'; },
    (bundle) => { bundle.bundleFingerprint = 'sha256:' + '0'.repeat(64); },
  ];

  for (const mutate of mutations) {
    const bundle = validBundle();
    mutate(bundle);
    const checked = validate(bundle);
    assert.strictEqual(checked.ok, false, 'tampered bundle unexpectedly validated');
    assert.ok(checked.errors.some((error) => /integrity|fingerprint|notes|metadata|title/i.test(error)), checked.errors.join('; '));
  }
});

test('trusted publication bundle rejects malformed scalar types and unknown fields', () => {
  const numericRunId = refingerprint({ ...validBundle(), runId: 550 });
  const numericRunIdResult = validate(numericRunId, { runId: 550 });
  assert.strictEqual(numericRunIdResult.ok, false);
  assert.ok(numericRunIdResult.errors.some((error) => /run id|runId|malformed/i.test(error)), numericRunIdResult.errors.join('; '));

  const extraField = refingerprint({ ...validBundle(), unexpected: true });
  const extraFieldResult = validate(extraField);
  assert.strictEqual(extraFieldResult.ok, false);
  assert.ok(extraFieldResult.errors.some((error) => /unknown|unexpected|field|shape/i.test(error)), extraFieldResult.errors.join('; '));
});

test('trusted publication bundle rejects a writer that changes notes and recomputes its internal fingerprints', () => {
  const changedNotes = Buffer.from('rewritten release notes\n', 'utf8');
  const rewritten = validBundle({
    notesBytes: changedNotes,
    expectedNotesSha256: digestBytes(changedNotes),
  });
  const checked = validate(rewritten);
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => /external|expected|integrity|notes/i.test(error)), checked.errors.join('; '));
});

test('builder and validator fail closed for empty notes and incomplete expected identity', () => {
  assert.throws(
    () => validBundle({ notesBytes: Buffer.from(' \n', 'utf8') }),
    /release notes.*empty|empty.*release notes/i,
  );

  const checked = validate(validBundle(), { targetTree: null });
  assert.strictEqual(checked.ok, false);
  assert.ok(checked.errors.some((error) => /expected.*tree|identity/i.test(error)), checked.errors.join('; '));
});

test('publication bundle CLI writes and validates a portable bundle', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-publication-bundle-'));
  try {
    const notesPath = path.join(temp, 'notes.md');
    const outputPath = path.join(temp, 'bundle.json');
    const digestPath = path.join(temp, 'notes-digest.json');
    const validatedNotesPath = path.join(temp, 'validated-notes.md');
    fs.writeFileSync(notesPath, validNotes());
    const build = spawnSync(process.execPath, [
      CLI,
      '--output', outputPath,
      '--notes-file', notesPath,
      '--run-id', IDENTITY.runId,
      '--tag', IDENTITY.tag,
      '--version', IDENTITY.version,
      '--target-commit', IDENTITY.targetCommit,
      '--target-tree', IDENTITY.targetTree,
      '--expected-notes-sha256', digestBytes(validNotes()),
      '--digest-output', digestPath,
    ], { cwd: temp, encoding: 'utf8' });
    assert.strictEqual(build.status, 0, build.stderr);
    assert.ok(fs.existsSync(outputPath));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(digestPath, 'utf8')), buildTrustedPublicationNotesDigest({
      runId: IDENTITY.runId,
      notesSha256: digestBytes(validNotes()),
    }));

    const verify = spawnSync(process.execPath, [
      CLI,
      '--bundle', outputPath,
      '--expected-run-id', IDENTITY.runId,
      '--expected-tag', IDENTITY.tag,
      '--expected-version', IDENTITY.version,
      '--expected-target-commit', IDENTITY.targetCommit,
      '--expected-target-tree', IDENTITY.targetTree,
      '--expected-notes-digest-file', digestPath,
      '--notes-output', validatedNotesPath,
    ], { cwd: temp, encoding: 'utf8' });
    assert.strictEqual(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /"ok": true/);
    assert.deepStrictEqual(fs.readFileSync(validatedNotesPath), validNotes());
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

  // Merged from tests/verify-publication-bundle.test.js.
  {

    const fs = require('node:fs');
    const crypto = require('node:crypto');
    const os = require('node:os');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    const {
      buildTrustedPublicationBundle,
      buildTrustedPublicationNotesDigest,
      digestBytes,
      digestJson,
    } = require('../scripts/lib/release-publication-bundle');

    const ROOT = path.join(__dirname, '..');
    const VERIFIER = path.join(ROOT, 'scripts', 'release', 'verify-publication-bundle.js');
    const RELEASE_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release.yml');
    const IDENTITY = Object.freeze({
      runId: '550-run-123',
      tag: 'v0.62.0',
      version: '0.62.0',
      targetCommit: 'a'.repeat(40),
      targetTree: 'b'.repeat(40),
    });

    function notes() {
      return Buffer.from('**feat(release)** — Preserve `$(literal)` and Unicode 測試.\n', 'utf8');
    }

    function writeDownloadedInputs(temp) {
      const notesBytes = notes();
      const notesSha256 = digestBytes(notesBytes);
      const bundle = buildTrustedPublicationBundle({
        ...IDENTITY,
        notesBytes,
        expectedNotesSha256: notesSha256,
      });
      fs.writeFileSync(path.join(temp, 'bundle.json'), `${JSON.stringify(bundle, null, 2)}\n`);
      fs.writeFileSync(path.join(temp, 'notes-digest.json'), `${JSON.stringify(buildTrustedPublicationNotesDigest({
        runId: IDENTITY.runId,
        notesSha256,
      }), null, 2)}\n`);
    }

    function invoke(temp, extraArgs = []) {
      return spawnSync(process.execPath, [
        path.join(temp, 'verify-publication-bundle.js'),
        '--bundle', path.join(temp, 'bundle.json'),
        '--expected-run-id', IDENTITY.runId,
        '--expected-tag', IDENTITY.tag,
        '--expected-version', IDENTITY.version,
        '--expected-target-commit', IDENTITY.targetCommit,
        '--expected-target-tree', IDENTITY.targetTree,
        '--expected-notes-digest-file', path.join(temp, 'notes-digest.json'),
        ...extraArgs,
      ], { cwd: temp, encoding: 'utf8' });
    }

    function digestFile(filePath) {
      return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')}`;
    }

    function extractPublicationVerifierGuard(workflowText) {
      const stepHeader = '      - name: Validate trusted publication bundle';
      const stepStart = workflowText.indexOf(stepHeader);
      assert.notStrictEqual(stepStart, -1, 'release workflow is missing the trusted publication validation step');
      assert.strictEqual(
        workflowText.indexOf(stepHeader, stepStart + stepHeader.length),
        -1,
        'release workflow has duplicate trusted publication validation steps',
      );

      const nextStepStart = workflowText.indexOf('\n      - name: ', stepStart + stepHeader.length);
      const stepText = workflowText.slice(stepStart, nextStepStart === -1 ? workflowText.length : nextStepStart);
      assert.match(
        stepText,
        /^\s+VERIFIER_SHA256:\s*\$\{\{\s*needs\.release\.outputs\.release_verifier_sha256\s*\}\}\s*$/m,
        'release workflow no longer binds the verifier digest to the release producer output',
      );

      const runMarker = '        run: |';
      const runStart = stepText.indexOf(runMarker);
      assert.notStrictEqual(runStart, -1, 'trusted publication validation step is missing its Bash run block');
      assert.strictEqual(stepText.indexOf(runMarker, runStart + runMarker.length), -1, 'trusted publication step has multiple run blocks');

      const runLines = stepText.slice(runStart + runMarker.length).replace(/^\r?\n/, '').split(/\r?\n/);
      const shellLines = [];
      for (const line of runLines) {
        if (line.startsWith('          ')) {
          shellLines.push(line.slice(10));
        } else if (line.trim() === '') {
          if (shellLines.length > 0) shellLines.push('');
        } else {
          break;
        }
      }
      const shell = shellLines.join('\n').trimEnd();
      assert.ok(shell.length > 0, 'trusted publication validation step has an empty Bash run block');

      const digestAssignment = shell.indexOf('actual_verifier_sha256=');
      const sha256sum = shell.indexOf('sha256sum "$verifier"');
      const comparison = shell.indexOf('if [ "$actual_verifier_sha256" != "$VERIFIER_SHA256" ]; then');
      const diagnostic = shell.indexOf('publication consumer: downloaded verifier digest does not match the producer binding');
      const failureExit = diagnostic === -1 ? -1 : shell.indexOf('exit 1', diagnostic);
      const comparisonEnd = failureExit === -1 ? -1 : shell.indexOf('\nfi', failureExit);
      const verifierExecution = shell.indexOf('node "$verifier"');

      assert.ok(digestAssignment !== -1 && sha256sum > digestAssignment, 'trusted publication step no longer computes the downloaded verifier digest');
      assert.ok(comparison > sha256sum, 'trusted publication step no longer compares the downloaded digest with the producer binding');
      assert.ok(diagnostic > comparison && failureExit > diagnostic, 'trusted publication digest mismatch no longer fails with the producer-binding diagnostic');
      assert.ok(comparisonEnd > failureExit && verifierExecution > comparisonEnd, 'trusted publication verifier execution must follow the digest mismatch guard');
      return shell;
    }

    test('standalone verifier consumes only downloaded bundle, digest, and verifier inputs', () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-publication-verifier-'));
      try {
        writeDownloadedInputs(temp);
        fs.copyFileSync(VERIFIER, path.join(temp, 'verify-publication-bundle.js'));
        const notesOutput = path.join(temp, 'validated-notes.md');
        const result = invoke(temp, ['--notes-output', notesOutput]);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.deepStrictEqual(fs.readFileSync(notesOutput), notes());
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });

    test('standalone verifier rejects a stale or foreign downloaded digest anchor', () => {
      for (const mutate of [
        (digest) => { digest.notesSha256 = digestBytes(Buffer.from('other notes\n', 'utf8')); },
        (digest) => { digest.runId = 'foreign-run'; },
      ]) {
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-publication-verifier-'));
        try {
          writeDownloadedInputs(temp);
          const digestPath = path.join(temp, 'notes-digest.json');
          const digest = JSON.parse(fs.readFileSync(digestPath, 'utf8'));
          mutate(digest);
          fs.writeFileSync(digestPath, `${JSON.stringify(digest, null, 2)}\n`);
          fs.copyFileSync(VERIFIER, path.join(temp, 'verify-publication-bundle.js'));
          const result = invoke(temp);
          assert.notStrictEqual(result.status, 0);
          assert.match(`${result.stdout}${result.stderr}`, /digest|foreign|stale|fingerprint|notes/i);
        } finally {
          fs.rmSync(temp, { recursive: true, force: true });
        }
      }
    });

    test('publish consumer rejects a changed downloaded verifier before executing it', () => {
      const workflowPath = process.env.DHPK_VERIFY_PUBLICATION_WORKFLOW_PATH || RELEASE_WORKFLOW;
      const workflowText = fs.readFileSync(workflowPath, 'utf8');
      const shellGuard = extractPublicationVerifierGuard(workflowText);
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-publication-verifier-'));
      try {
        const verifierDir = path.join(temp, 'dhpk-release-publication-bundle-verifier');
        const bundleDir = path.join(temp, 'dhpk-release-publication-bundle');
        const digestDir = path.join(temp, 'dhpk-release-publication-notes-digest');
        fs.mkdirSync(verifierDir);
        fs.mkdirSync(bundleDir);
        fs.mkdirSync(digestDir);

        const copiedVerifier = path.join(temp, 'verify-publication-bundle.js');
        fs.copyFileSync(VERIFIER, copiedVerifier);
        const expectedVerifierSha256 = digestFile(copiedVerifier);
        fs.copyFileSync(copiedVerifier, path.join(verifierDir, 'verify-publication-bundle.js'));
        fs.writeFileSync(path.join(bundleDir, 'dhpk-release-publication-bundle.json'), '{}\n');
        fs.writeFileSync(path.join(digestDir, 'dhpk-release-publication-notes-digest.json'), '{}\n');

        const mockBin = path.join(temp, 'mock-bin');
        fs.mkdirSync(mockBin);
        const nodeTrace = path.join(temp, 'node-invocations.log');
        const mockNode = path.join(mockBin, 'node');
        fs.writeFileSync(mockNode, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$MOCK_NODE_TRACE"\n', { mode: 0o755 });
        fs.chmodSync(mockNode, 0o755);
        const mockSha256sum = path.join(mockBin, 'sha256sum');
        fs.writeFileSync(mockSha256sum, '#!/bin/sh\nexec shasum -a 256 "$@"\n', { mode: 0o755 });
        fs.chmodSync(mockSha256sum, 0o755);

        const runGuard = () => spawnSync('bash', [
          '--noprofile',
          '--norc',
          '-e',
          '-o', 'pipefail',
          '-c', shellGuard,
        ], {
          cwd: temp,
          encoding: 'utf8',
          env: {
            ...process.env,
            RUNNER_TEMP: temp,
            VERIFIER_SHA256: expectedVerifierSha256,
            EXPECTED_NOTES_SHA256: digestBytes(notes()),
            TARGET_COMMIT: IDENTITY.targetCommit,
            TARGET_TREE: IDENTITY.targetTree,
            GITHUB_RUN_ID: IDENTITY.runId,
            GITHUB_REF_NAME: IDENTITY.tag,
            MOCK_NODE_TRACE: nodeTrace,
            PATH: `${mockBin}${path.delimiter}${process.env.PATH || ''}`,
          },
        });

        const originalResult = runGuard();
        assert.strictEqual(originalResult.status, 0, `${originalResult.stdout}${originalResult.stderr}`);
        assert.match(fs.readFileSync(nodeTrace, 'utf8'), /verify-publication-bundle\.js/);

        fs.rmSync(nodeTrace, { force: true });
        fs.appendFileSync(path.join(verifierDir, 'verify-publication-bundle.js'), '\n// tampered downloaded verifier\n');
        const tamperedResult = runGuard();
        assert.notStrictEqual(tamperedResult.status, 0);
        assert.match(tamperedResult.stderr, /downloaded verifier digest does not match the producer binding/);
        assert.strictEqual(fs.existsSync(nodeTrace), false, 'the downloaded verifier ran before its producer binding was checked');
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });

    test('producer digest rejects coordinated bundle and digest replacement', () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-publication-verifier-'));
      try {
        writeDownloadedInputs(temp);
        const bundlePath = path.join(temp, 'bundle.json');
        const digestPath = path.join(temp, 'notes-digest.json');
        const independentlyDigestBytes = (bytes) => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
        const expectedProducerDigest = independentlyDigestBytes(notes());
        const changedNotes = Buffer.from('attacker-controlled notes\n', 'utf8');
        const changedNotesDigest = independentlyDigestBytes(changedNotes);
        const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
        bundle.publication.notes.data = changedNotes.toString('base64');
        bundle.publication.notes.byteLength = changedNotes.length;
        bundle.publication.notes.sha256 = changedNotesDigest;
        const { bundleFingerprint: _bundleFingerprint, ...withoutBundleFingerprint } = bundle;
        bundle.bundleFingerprint = digestJson(withoutBundleFingerprint);
        fs.writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`);

        const digest = JSON.parse(fs.readFileSync(digestPath, 'utf8'));
        digest.notesSha256 = changedNotesDigest;
        const { digestFingerprint: _digestFingerprint, ...withoutDigestFingerprint } = digest;
        digest.digestFingerprint = digestJson(withoutDigestFingerprint);
        fs.writeFileSync(digestPath, `${JSON.stringify(digest, null, 2)}\n`);
        fs.copyFileSync(VERIFIER, path.join(temp, 'verify-publication-bundle.js'));

        const result = invoke(temp, ['--expected-notes-sha256', expectedProducerDigest]);
        const output = `${result.stdout}${result.stderr}`;
        assert.notStrictEqual(result.status, 0, output);
        assert.match(output, /producer and downloaded publication notes digests do not match/);
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });
  }

// --- publication conformance ---

const VERSION = '1.2.3';
const LISTING = {
  shortDescription: 'Skills for software delivery',
  longDescription: 'A plugin with 1 general workflows and 1 bundled specialist reference resources.',
  composerIcon: './assets/icon.svg',
  logo: './assets/icon.svg',
};
const withListing = (overrides = {}) => ({ extensions: { 'com.openai': { interface: { ...LISTING, ...overrides } } } });
const manifest = (extra = {}) => Buffer.from(JSON.stringify({ name: 'dhpk', version: VERSION, ...withListing(), ...extra }));
const tree = (overrides = {}) => new Map(Object.entries({
  'plugin.json': manifest(),
  'skills/a/SKILL.md': Buffer.from('---\nname: a\n---\n'),
  'skills/a/references/b/REFERENCE.md': Buffer.from('---\nname: b\n---\n'),
  'assets/icon.svg': Buffer.from('<svg/>'),
  ...overrides,
}));

test('conformant Public Plugin passes', () => {
  assert.deepStrictEqual(checkPublicPlugin(tree(), { version: VERSION }), []);
});

test('Public Plugin with a hooks directory fails', () => {
  const errors = checkPublicPlugin(tree({ 'hooks/hooks.json': Buffer.from('{}') }), { version: VERSION });
  assert.ok(errors.some((error) => /hooks/.test(error)), errors.join('; '));
});

test('Public Plugin with a hooks manifest key fails', () => {
  const errors = checkPublicPlugin(tree({ 'plugin.json': manifest({ hooks: './hooks/hooks.json' }) }), { version: VERSION });
  assert.ok(errors.some((error) => /hooks/.test(error)), errors.join('; '));
});

test('Public Plugin hooks inside the Codex manifest fail', () => {
  const errors = checkPublicPlugin(tree({ '.codex-plugin/plugin.json': manifest({ hooks: {} }) }), { version: VERSION });
  assert.ok(errors.some((error) => /hooks/.test(error)), errors.join('; '));
});

test('Public Plugin version differing from package.json fails', () => {
  const errors = checkPublicPlugin(tree({ 'plugin.json': manifest({ version: '0.64.4' }) }), { version: VERSION });
  assert.ok(errors.some((error) => /0\.64\.4/.test(error) && /1\.2\.3/.test(error)), errors.join('; '));
});

test('Public Plugin without a manifest fails', () => {
  const files = tree();
  files.delete('plugin.json');
  assert.ok(checkPublicPlugin(files, { version: VERSION }).length > 0);
});

const run1 = (files) => checkPublicPlugin(files, { version: VERSION });
const mentions = (errors, pattern) => errors.some((error) => pattern.test(error));

test('conformant Public Plugin passes with catalog counts', () => {
  assert.deepStrictEqual(run1(tree()), []);
});

test('Public Plugin carrying distribution.yaml fails', () => {
  const errors = run1(tree({ 'skills/a/distribution.yaml': Buffer.from('{}') }));
  assert.ok(mentions(errors, /distribution\.yaml/), errors.join('; '));
});

test('Public Plugin skill with dhpk metadata fails', () => {
  const skill = Buffer.from('---\nname: a\nmetadata:\n  dhpk-capability-id: "x"\n---\n');
  const errors = run1(tree({ 'skills/a/SKILL.md': skill }));
  assert.ok(mentions(errors, /dhpk-capability-id/), errors.join('; '));
});

test('Public Plugin with a nested reference SKILL.md fails', () => {
  const errors = run1(tree({ 'skills/a/references/c/SKILL.md': Buffer.from('---\nname: c\n---\n') }));
  assert.ok(mentions(errors, /skills\/a\/references\/c\/SKILL\.md/), errors.join('; '));
});

test('Public Plugin icon outside ./assets/ fails', () => {
  const errors = run1(tree({ 'plugin.json': manifest(withListing({ logo: './skills/a/assets/icon.svg' })) }));
  assert.ok(mentions(errors, /logo/), errors.join('; '));
});

test('Public Plugin icon missing from the tree fails', () => {
  const files = tree();
  files.delete('assets/icon.svg');
  assert.ok(mentions(run1(files), /composerIcon/));
});

test('Public Plugin shortDescription over 30 characters fails', () => {
  const errors = run1(tree({ 'plugin.json': manifest(withListing({ shortDescription: 'x'.repeat(31) })) }));
  assert.ok(mentions(errors, /shortDescription/), errors.join('; '));
});

test('Public Plugin truncated shortDescription fails', () => {
  const errors = run1(tree({ 'plugin.json': manifest(withListing({ shortDescription: 'Skills for software...' })) }));
  assert.ok(mentions(errors, /shortDescription/), errors.join('; '));
});

test('Public Plugin longDescription counts that disagree with the content fail', () => {
  const stale = 'A plugin with 15 general workflows and 45 bundled specialist reference resources.';
  const errors = run1(tree({ 'plugin.json': manifest(withListing({ longDescription: stale })) }));
  assert.ok(mentions(errors, /15 workflows/) && mentions(errors, /45 reference/), errors.join('; '));
});

test('Public Plugin longDescription without counts fails', () => {
  const errors = run1(tree({ 'plugin.json': manifest(withListing({ longDescription: 'No numbers here.' })) }));
  assert.ok(mentions(errors, /longDescription/), errors.join('; '));
});

test('Public Plugin longDescription with an unresolved count token fails', () => {
  const errors = run1(tree({ 'plugin.json': manifest(withListing({ longDescription: '{workflowCount} general workflows and {referenceCount} bundled specialist reference resources.' })) }));
  assert.ok(mentions(errors, /longDescription/), errors.join('; '));
});

const words = (count) => Buffer.from(Array.from({ length: count }, () => 'word').join(' '));
const directoryManifest = (extra = {}) => Buffer.from(JSON.stringify({
  name: 'dhpk', version: VERSION, homepage: 'https://example.com/dhpk', repository: 'https://example.com/dhpk.git',
  icon: './.claude-plugin/icon.png', ...extra,
}));
// A null override removes that file from the tree.
const directoryTree = (overrides = {}) => {
  const files = new Map(Object.entries({
    '.claude-plugin/plugin.json': directoryManifest(),
    '.claude-plugin/icon.png': Buffer.from('png'),
    'README.md': words(45),
    LICENSE: Buffer.from('MIT'),
    'skills/a/SKILL.md': Buffer.from('---\nname: a\n---\n'),
    ...overrides,
  }));
  for (const [file, value] of [...files]) if (value === null) files.delete(file);
  return files;
};
const directoryErrors = (overrides) => checkDirectoryPlugin(directoryTree(overrides), { version: VERSION });

test('conformant Directory Plugin passes', () => {
  assert.deepStrictEqual(directoryErrors(), []);
});

test('Directory Plugin report shares structured CLI rules', () => {
  const files = directoryTree({
    'skills/a/SKILL.md': Buffer.from('---\nname: a\ndescription: "a"\n---\nUse `dhpk:code-reviewer`.\n'),
  });
  const report = checkDirectoryPluginReport(files, { version: VERSION });
  assert.ok(report.errors.some((error) => error.file === 'skills/a/SKILL.md' && error.rule === 'namespace-rewrite'), JSON.stringify(report));
});

test('Directory Plugin carrying docs, CI, or release files fails', () => {
  for (const file of ['docs/guide.md', 'docs/contracts/other.md', '.github/workflows/ci.yml', 'scripts/ci/gen.js', 'scripts/release/prepare.js']) {
    const errors = directoryErrors({ [file]: Buffer.from('x') });
    assert.ok(errors.some((error) => error.includes(file)), `${file}: ${errors.join('; ')}`);
  }
});

test('Directory Plugin keeps runtime scripts and hooks', () => {
  assert.deepStrictEqual(directoryErrors({
    'docs/contracts/artifact-contract.md': Buffer.from('x'),
    'scripts/hooks/a.sh': Buffer.from('x'), 'hooks/hooks.json': Buffer.from('{}'), 'scripts/ci/_lib/frontmatter.js': Buffer.from('x'),
  }), []);
});

test('Directory Plugin README under 40 words fails and 40 words passes', () => {
  const errors = directoryErrors({ 'README.md': words(39) });
  assert.ok(errors.some((error) => /40 words/.test(error)), errors.join('; '));
  assert.deepStrictEqual(directoryErrors({ 'README.md': words(40) }), []);
});

test('Directory Plugin missing README or LICENSE fails', () => {
  assert.ok(directoryErrors({ 'README.md': null }).some((error) => /README/.test(error)));
  assert.ok(directoryErrors({ LICENSE: null }).some((error) => /LICENSE/.test(error)));
});

test('Directory Plugin manifest without repository or URL fields fails', () => {
  for (const field of ['repository', 'homepage']) {
    const manifest = JSON.parse(directoryManifest().toString());
    delete manifest[field];
    const errors = directoryErrors({ '.claude-plugin/plugin.json': Buffer.from(JSON.stringify(manifest)) });
    assert.ok(errors.some((error) => error.includes(field)), `${field}: ${errors.join('; ')}`);
  }
});

test('Directory Plugin manifest may omit the listing icon', () => {
  const manifest = JSON.parse(directoryManifest().toString());
  delete manifest.icon;
  assert.deepStrictEqual(directoryErrors({
    '.claude-plugin/plugin.json': Buffer.from(JSON.stringify(manifest)),
    '.claude-plugin/icon.png': null,
  }), []);
});

test('Directory Plugin icon that is not packaged fails', () => {
  const errors = directoryErrors({ '.claude-plugin/icon.png': null });
  assert.ok(errors.some((error) => /icon/.test(error)), errors.join('; '));
});

test('Directory Plugin non-https URL field fails', () => {
  const errors = directoryErrors({ '.claude-plugin/plugin.json': directoryManifest({ repository: 'git@host:x.git' }) });
  assert.ok(errors.some((error) => /repository/.test(error)), errors.join('; '));
});

test('Directory Plugin version differing from package.json fails', () => {
  const errors = directoryErrors({ '.claude-plugin/plugin.json': directoryManifest({ version: '0.64.4' }) });
  assert.ok(errors.some((error) => /0\.64\.4/.test(error) && /1\.2\.3/.test(error)), errors.join('; '));
});

test('Directory Plugin without a manifest fails', () => {
  assert.ok(directoryErrors({ '.claude-plugin/plugin.json': null }).some((error) => /plugin\.json/.test(error)));
});

const filler = (count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`skills/a/references/f${index}.md`, Buffer.from('x')]));
// directoryTree already holds 5 files.
const BASE_FILES = 5;

test('Directory Plugin at 512 files passes and 513 files fails', () => {
  assert.deepStrictEqual(directoryErrors(filler(512 - BASE_FILES)), []);
  const errors = directoryErrors(filler(513 - BASE_FILES));
  assert.ok(errors.some((error) => /513 files/.test(error) && /512/.test(error)), errors.join('; '));
  assert.ok(errors.some((error) => /reduce the file count/i.test(error) && /ADR-0051/.test(error)), errors.join('; '));
});

test('Directory Plugin non-image file over 256 KiB fails and 256 KiB passes', () => {
  assert.deepStrictEqual(directoryErrors({ 'scripts/a.js': Buffer.alloc(256 * 1024) }), []);
  const errors = directoryErrors({ 'scripts/big.js': Buffer.alloc(256 * 1024 + 1) });
  assert.ok(errors.some((error) => error.includes('scripts/big.js') && /256 KiB/.test(error)), errors.join('; '));
});

test('Directory Plugin image over 256 KiB is allowed', () => {
  assert.deepStrictEqual(directoryErrors({ '.claude-plugin/icon.png': Buffer.alloc(300 * 1024) }), []);
});

test('claude plugin validate passes when the runner exits 0', () => {
  const seen = [];
  assert.deepStrictEqual(runClaudeValidate('/pkg', (directory) => { seen.push(directory); return { status: 0, output: 'ok' }; }), []);
  assert.deepStrictEqual(seen, ['/pkg']);
});

test('claude plugin validate failure and missing CLI are reported', () => {
  const failed = runClaudeValidate('/pkg', () => ({ status: 1, output: 'missing README' }));
  assert.ok(failed.some((error) => /exit 1/.test(error) && /missing README/.test(error)), failed.join('; '));
  const missing = runClaudeValidate('/pkg', () => ({ error: 'ENOENT' }));
  assert.ok(missing.some((error) => /could not run/.test(error)), missing.join('; '));
});

test('strict Claude validation accepts only the expected missing-icon advisory', () => {
  const icon = {
    code: 'ICON_MISSING', severity: 'warning', blocking: false, hold: false,
    file: '.claude-plugin/plugin.json', field: 'icon',
  };
  const report = {
    success: false, strict: true,
    manifest: { errors: [], warnings: [] },
    contents: [],
    directory: { profile: 'directory', incomplete: false, undecided: [], findings: [icon] },
  };
  const run = (data) => runClaudeValidate('/pkg', () => ({ status: 1, output: JSON.stringify(data) }));
  assert.deepStrictEqual(run(report), []);
  assert.notStrictEqual(run({ ...report, manifest: { ...report.manifest, warnings: ['other warning'] } }).length, 0);
  assert.notStrictEqual(run({ ...report, directory: { ...report.directory, incomplete: true } }).length, 0);
  assert.notStrictEqual(run({ ...report, directory: { ...report.directory, findings: [{ ...icon, hold: true }] } }).length, 0);
  assert.notStrictEqual(run({ ...report, directory: { ...report.directory, findings: [icon, { code: 'OTHER' }] } }).length, 0);
});

const skillWith = (text) => tree({ 'skills/a/references/guide.md': Buffer.from(text) });

test('Public Plugin may name consumer-project output, cache, and settings paths', () => {
  for (const text of [
    'Write to `.claude/artifacts/reviews/x.md` or `.codex/artifacts/reviews/x.md`.',
    'Logs go under `.claude/cache/verify/<repoKey>/`; see ~/.claude/cache/repo-intake/.',
    'Read `.claude/settings.local.json` before `.claude/settings.json`; see `.codex/config.toml`.',
    'Run `node .claude/dhpk/skills/repo-verify/scripts/verify-runner.js` when present.',
    'Excludes `.claude/`, `.codex/` and `.git/` directories.',
  ]) assert.deepStrictEqual(run1(skillWith(text)), [], text);
});

test('Public Plugin telling the agent to read dhpk-internal harness content fails', () => {
  for (const text of [
    'Read `.claude/rules/execution-policy.md` first.',
    'Delegate to `.claude/agents/code-reviewer.md`.',
    'See `.codex/agents/tdd-guide.toml`.',
    'Follow .claude/docs/guide.md.',
  ]) {
    const errors = run1(skillWith(text));
    assert.ok(mentions(errors, /dhpk-internal path \.(claude|codex)\//), `${text}: ${errors.join('; ')}`);
  }
});

test('Public Plugin harness path allowance is per file for shipped scripts', () => {
  const comment = Buffer.from('# see .claude/rules/dev-workflow-project.md\n');
  assert.deepStrictEqual(run1(tree({ 'skills/a/scripts/prepare_dev_scope.py': comment })), []);
  assert.ok(run1(tree({ 'skills/a/scripts/other.py': comment })).length > 0);
});

run('release-publication');
