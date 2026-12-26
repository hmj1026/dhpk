'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { execute, parseRequest } = require('../scripts/lib/dhpk-distribution');

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openai-cli-'));
  const root = path.join(directory, 'source');
  const output = path.join(directory, 'artifact');
  fs.mkdirSync(path.join(root, 'manifests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills/alpha'), { recursive: true });
  const write = (file, value) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  write('package.json', { name: 'dhpk', version: '1.2.3' });
  write('manifests/distribution-inventory.json', {
    skills: [{ id: 'alpha', name: 'alpha', path: 'skills/alpha', surfaces: [], profiles: ['core'] }],
  });
  write('manifests/marketplace-selection.json', {
    skills: [{ id: 'alpha', kind: 'entry', owner: null, selection: 'common', authority: 'read-only' }],
  });
  fs.writeFileSync(path.join(root, 'skills/alpha/SKILL.md'), '---\nname: alpha\ndescription: Test skill.\n---\nInstructions.\n');
  const listing = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: 'dhpk', description: 'A fixture workflow package.',
    extensions: { 'com.openai': { interface: {
      displayName: 'Fixture', shortDescription: 'Test workflow',
      longDescription: 'A test workflow package.', developerName: 'Fixture', category: 'Developer Tools',
    } } },
  };
  write('manifests/listing-metadata.json', listing);
  const manifest = path.join(directory, 'listing.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...listing, version: '1.2.3' }));
  const git = (args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
  };
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const generate = () => execute(['openai-submission', 'generate', '--output', output, '--manifest', manifest], root);
  return { directory, root, output, manifest, generate, git };
}

test('official submission generation rejects partial catalog selectors', () => {
  assert.strictEqual(parseRequest(['openai-submission', 'generate']).ok, true);
  const valid = parseRequest(['openai-submission', 'generate', '--manifest', 'listing.json']);
  assert.strictEqual(valid.ok, true, valid.error);
  for (const selector of [['--skill', 'alpha'], ['--profile', 'minimal'], ['--standalone', 'alpha']]) {
    assert.strictEqual(parseRequest(['openai-submission', 'generate', '--manifest', 'listing.json', ...selector]).ok, false);
  }
});

test('generation without --manifest renders the listing from the single metadata source at the package.json version', () => {
  const f = fixture();
  try {
    const result = execute(['openai-submission', 'generate', '--output', f.output], f.root);
    assert.strictEqual(result.ok, true, result.error || JSON.stringify(result.payload));
    const verified = execute(['openai-submission', 'verify', '--output', f.output], f.root);
    assert.strictEqual(verified.ok, true, verified.error || JSON.stringify(verified.payload));
    assert.strictEqual(result.payload.provenance.provenance.version, '1.2.3');
  } finally {
    fs.rmSync(f.directory, { recursive: true, force: true });
  }
});

test('the command generates and validates a reproducible artifact from a clean source commit', () => {
  const f = fixture();
  try {
    const first = f.generate();
    assert.strictEqual(first.ok, true, first.error || JSON.stringify(first.payload));
    const zip = fs.readFileSync(path.join(f.output, 'package.zip'));
    const second = f.generate();
    assert.strictEqual(second.ok, true, second.error);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), zip);
    for (const operation of ['validate', 'verify']) {
      const checked = execute(['openai-submission', operation, '--output', f.output], f.root);
      assert.strictEqual(checked.ok, true, checked.error || JSON.stringify(checked.payload));
      assert.strictEqual(checked.payload.evidence.runtime, 'NOT_RUN');
    }
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('tracked listing SVGs generate a reproducible artifact with matching fingerprints', () => {
  const f = fixture();
  try {
    const iconPath = 'skills/alpha/assets/dhpk-icon.svg';
    const iconBytes = Buffer.from([
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">',
      '<rect width="48" height="48" fill="#ffffff"/>',
      '</svg>',
      '',
    ].join('\n'));
    fs.mkdirSync(path.dirname(path.join(f.root, iconPath)), { recursive: true });
    fs.writeFileSync(path.join(f.root, iconPath), iconBytes);
    f.git(['add', iconPath]);
    f.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'add listing icon']);

    const listing = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
    listing.extensions['com.openai'].interface.composerIcon = `./${iconPath}`;
    listing.extensions['com.openai'].interface.logo = `./${iconPath}`;
    fs.writeFileSync(f.manifest, JSON.stringify(listing));

    const first = f.generate();
    assert.strictEqual(first.ok, true, first.error);
    const zip = fs.readFileSync(path.join(f.output, 'package.zip'));
    const receipt = JSON.parse(fs.readFileSync(path.join(f.output, 'provenance.json'), 'utf8'));
    assert.strictEqual(
      receipt.provenance.fileFingerprints['assets/dhpk-icon.svg'],
      crypto.createHash('sha256').update(iconBytes).digest('hex'),
    );

    const second = f.generate();
    assert.strictEqual(second.ok, true, second.error);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), zip);
    for (const operation of ['validate', 'verify']) {
      const checked = execute(['openai-submission', operation, '--output', f.output], f.root);
      assert.strictEqual(checked.ok, true, checked.error || JSON.stringify(checked.payload));
    }
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('the actual distribution CLI flushes complete large provenance JSON before exit', () => {
  const f = fixture();
  try {
    const scriptDirectory = path.join(f.root, 'scripts');
    fs.mkdirSync(scriptDirectory, { recursive: true });
    const actualCli = path.resolve(__dirname, '../scripts/dhpk-distribution.js');
    const fixtureCli = path.join(scriptDirectory, 'dhpk-distribution.js');
    fs.copyFileSync(actualCli, fixtureCli);
    const fixtureLibraryDirectory = path.join(scriptDirectory, 'lib');
    fs.mkdirSync(fixtureLibraryDirectory);
    const actualDistributionLibrary = path.resolve(__dirname, '../scripts/lib/dhpk-distribution.js');
    fs.writeFileSync(
      path.join(fixtureLibraryDirectory, 'dhpk-distribution.js'),
      `module.exports = require(${JSON.stringify(actualDistributionLibrary)});\n`,
    );

    // The entry script filters PATH before it loads the rest.
    fs.writeFileSync(
      path.join(fixtureLibraryDirectory, 'host-executable.js'),
      `module.exports = require(${JSON.stringify(path.resolve(__dirname, '../scripts/lib/host-executable.js'))});\n`,
    );

    const referenceDirectory = path.join(f.root, 'skills/alpha/references');
    fs.mkdirSync(referenceDirectory, { recursive: true });
    const resourceCount = 600;
    for (let index = 0; index < resourceCount; index += 1) {
      const name = `reference-${String(index).padStart(4, '0')}.txt`;
      fs.writeFileSync(path.join(referenceDirectory, name), `Reference fixture ${String(index).padStart(4, '0')}.\n`);
    }

    f.git(['add', 'scripts/dhpk-distribution.js', 'scripts/lib/dhpk-distribution.js', 'scripts/lib/host-executable.js', 'skills/alpha/references']);
    f.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'large CLI provenance fixture']);
    assert.deepStrictEqual(fs.readFileSync(fixtureCli), fs.readFileSync(actualCli));

    const direct = f.generate();
    assert.strictEqual(direct.ok, true, direct.error || JSON.stringify(direct.payload));
    const expectedJson = JSON.stringify(direct.payload);
    assert.ok(expectedJson.length > 64 * 1024, `complete CLI payload should exceed 64 KiB; got ${expectedJson.length}`);

    const result = spawnSync(process.execPath, [
      fixtureCli,
      'openai-submission',
      'generate',
      '--output', f.output,
      '--manifest', f.manifest,
    ], {
      cwd: f.root,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.strictEqual(result.error, undefined, result.error && result.error.message);
    assert.strictEqual(result.status, 0, result.stderr);

    let payload;
    assert.doesNotThrow(
      () => { payload = JSON.parse(result.stdout); },
      `the piped CLI output (${result.stdout.length} bytes) must be complete JSON`,
    );
    assert.ok(result.stdout.length > 64 * 1024, 'the fixture must exceed the pipe buffer boundary');
    assert.deepStrictEqual(payload, direct.payload);
    assert.strictEqual(payload.surface, 'openai-submission');
    assert.strictEqual(payload.operation, 'generate');
    assert.strictEqual(payload.verdict, 'PASS');
    assert.ok(payload.provenance.provenance.sourceIdentity.commit);
    assert.ok(payload.provenance.provenance.sourceIdentity.tree);
    const fingerprints = payload.provenance.provenance.fileFingerprints;
    // SKILL.md, plugin.json, and .codex-plugin/plugin.json beside the references.
    assert.strictEqual(Object.keys(fingerprints).length, resourceCount + 3);
    assert.strictEqual(
      fingerprints['skills/alpha/references/reference-0599.txt'],
      crypto.createHash('sha256').update('Reference fixture 0599.\n').digest('hex'),
    );
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('invalid listing icon references preserve the previous verifiable artifact', () => {
  const f = fixture();
  try {
    const first = f.generate();
    assert.strictEqual(first.ok, true, first.error);
    const zip = fs.readFileSync(path.join(f.output, 'package.zip'));

    const listing = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
    listing.extensions['com.openai'].interface.composerIcon = './skills/alpha/assets/missing.svg';
    fs.writeFileSync(f.manifest, JSON.stringify(listing));
    const rejected = f.generate();
    assert.strictEqual(rejected.ok, false, 'an invalid listing asset must fail before publication');
    assert.match(rejected.error, /composerIcon|missing|asset/i);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), zip);
    assert.strictEqual(execute(['openai-submission', 'verify', '--output', f.output], f.root).ok, true);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('committed executable modes determine ZIP bytes when local filemode tracking is disabled', () => {
  const f = fixture();
  try {
    f.git(['config', 'core.filemode', 'false']);
    const first = f.generate();
    assert.strictEqual(first.ok, true, first.error);
    const before = fs.readFileSync(path.join(f.output, 'package.zip'));
    fs.chmodSync(path.join(f.root, 'skills/alpha/SKILL.md'), 0o755);
    const second = f.generate();
    assert.strictEqual(second.ok, true, second.error);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), before);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('verify rejects malformed nested provenance even when the ZIP digest is unchanged', () => {
  const f = fixture();
  try {
    assert.strictEqual(f.generate().ok, true);
    const receiptPath = path.join(f.output, 'provenance.json');
    const original = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    for (const mutate of [
      (receipt) => { receipt.provenance.sourceIdentity.commit = 'not-a-commit'; },
      (receipt) => { receipt.provenance.fileFingerprints = {}; },
      (receipt) => { receipt.provenance.selectionDigest = '0'.repeat(64); },
    ]) {
      const receipt = JSON.parse(JSON.stringify(original));
      mutate(receipt);
      fs.writeFileSync(receiptPath, JSON.stringify(receipt));
      const checked = execute(['openai-submission', 'verify', '--output', f.output], f.root);
      assert.strictEqual(checked.ok, false, 'malformed nested receipt must fail');
      assert.match(checked.error, /provenance|fingerprints/i);
    }
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('invalid source versions fail before an artifact is published', () => {
  const f = fixture();
  try {
    const listing = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
    fs.writeFileSync(f.manifest, JSON.stringify({ ...listing, version: 'garbage' }));
    const result = execute(['openai-submission', 'generate', '--output', f.output, '--manifest', f.manifest, '--version', 'garbage'], f.root);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /version|SemVer/i);
    assert.strictEqual(fs.existsSync(f.output), false);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('oversized provenance is rejected before replacing the previous verifiable artifact', () => {
  const f = fixture();
  try {
    assert.strictEqual(f.generate().ok, true);
    const before = fs.readFileSync(path.join(f.output, 'package.zip'));
    const directory = path.join(f.root, 'skills/alpha/references', ...Array(6).fill('r'.repeat(120)));
    fs.mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 3000; index += 1) fs.writeFileSync(path.join(directory, `${index}.txt`), 'Resource.\n');
    f.git(['add', '.']);
    f.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'long resource paths']);
    const result = f.generate();
    assert.strictEqual(result.ok, false, 'publication must not exceed the owner receipt read limit');
    assert.match(result.error, /receipt.*(?:exceed|limit|large)/i);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), before);
    assert.strictEqual(execute(['openai-submission', 'verify', '--output', f.output], f.root).ok, true);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('dirty source and foreign output are rejected without replacing existing bytes', () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.output);
    fs.writeFileSync(path.join(f.output, 'keep.txt'), 'user owned');
    const foreign = f.generate();
    assert.strictEqual(foreign.ok, false);
    assert.match(foreign.error, /foreign|owner|receipt/i);
    assert.strictEqual(fs.readFileSync(path.join(f.output, 'keep.txt'), 'utf8'), 'user owned');
    fs.rmSync(f.output, { recursive: true });
    fs.appendFileSync(path.join(f.root, 'skills/alpha/SKILL.md'), 'Dirty source.\n');
    const dirty = f.generate();
    assert.strictEqual(dirty.ok, false);
    assert.match(dirty.error, /clean|dirty/i);
    assert.strictEqual(fs.existsSync(f.output), false);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('oversized listing input is rejected before parsing or publishing', () => {
  const f = fixture();
  try {
    fs.writeFileSync(f.manifest, ' '.repeat(65537));
    const result = f.generate();
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /65536-byte limit/);
    assert.strictEqual(fs.existsSync(f.output), false);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('ignored per-skill files cannot enter an artifact from an otherwise clean Git checkout', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, '.gitignore'), '.env\n');
    f.git(['add', '.gitignore']);
    f.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'ignore fixture']);
    fs.writeFileSync(path.join(f.root, 'skills/alpha/.env'), 'FIXTURE_ONLY=private-local-input\n');
    const status = spawnSync('git', ['-C', f.root, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.strictEqual(status.stdout, '');
    const result = f.generate();
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /tracked|allowlist|Git tree/i);
    assert.match(result.error, /skills\/alpha\/\.env/);
    assert.strictEqual(fs.existsSync(f.output), false);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

test('invalid listing and symlink destinations preserve the previously generated artifact', () => {
  const f = fixture();
  try {
    assert.strictEqual(f.generate().ok, true);
    const bytes = fs.readFileSync(path.join(f.output, 'package.zip'));
    const listing = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
    listing.extensions['com.openai'].interface.displayName = 'x'.repeat(31);
    fs.writeFileSync(f.manifest, JSON.stringify(listing));
    assert.strictEqual(f.generate().ok, false);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), bytes);
    const linked = path.join(f.directory, 'linked');
    fs.symlinkSync(f.output, linked, 'dir');
    const result = execute(['openai-submission', 'generate', '--manifest', f.manifest, '--output', linked], f.root);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /symlink/i);
    assert.deepStrictEqual(fs.readFileSync(path.join(f.output, 'package.zip')), bytes);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

run('openai-submission-cli');
