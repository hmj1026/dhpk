'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');
const { execute, parseRequest } = require('../scripts/lib/dhpk-distribution');
const { validateOpenaiListingAssets } = require('../scripts/lib/openai-submission-assets');
const { encodeOpenaiSubmissionZip, validateOpenaiSubmissionBytes } = require('../scripts/lib/openai-submission-zip');

// --- cli ---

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

// --- assets ---

const ASSET_PATH = './assets/dhpk-icon.svg';
const SAFE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">',
  '  <rect x="0" y="0" width="48" height="48" fill="#ffffff"/>',
  '</svg>',
  '',
].join('\n');

function listing(overrides = {}) {
  return {
    displayName: 'DHPK',
    shortDescription: 'Developer workflow skills',
    longDescription: 'A portable collection of developer workflow skills.',
    developerName: 'DHPK Project',
    category: 'Developer Tools',
    ...overrides,
  };
}

function assetFiles(svg = SAFE_SVG) {
  return new Map([[ASSET_PATH.slice(2), Buffer.from(svg, 'utf8')]]);
}

function errorText(errors) {
  return Array.isArray(errors) ? errors.join('\n') : String(errors);
}

test('listing assets remain optional for portable fixtures', () => {
  assert.deepStrictEqual(validateOpenaiListingAssets(listing(), new Map()), []);
});

test('contained passive SVG can back both listing icon fields', () => {
  assert.deepStrictEqual(validateOpenaiListingAssets(
    listing({ composerIcon: ASSET_PATH, logo: ASSET_PATH }),
    assetFiles(),
  ), []);
});

test('contained passive SVG can back both dark listing icon fields', () => {
  assert.deepStrictEqual(validateOpenaiListingAssets(
    listing({ composerIconDark: ASSET_PATH, logoDark: ASSET_PATH }),
    assetFiles(),
  ), []);
});

test('supplied dark listing icon fields must resolve to included SVG assets', () => {
  for (const field of ['composerIconDark', 'logoDark']) {
    const errors = validateOpenaiListingAssets(listing({ [field]: ASSET_PATH }), new Map());
    assert.match(errorText(errors), new RegExp(field));
    assert.match(errorText(errors), /missing|not found|contained/i);
  }
});

test('dark listing icon fields reject escaping package paths', () => {
  for (const field of ['composerIconDark', 'logoDark']) {
    const errors = validateOpenaiListingAssets(
      listing({ [field]: './assets/../../outside.svg' }),
      assetFiles(),
    );
    assert.notStrictEqual(errors.length, 0, field);
  }
});

test('dark listing icon fields reject active SVG content', () => {
  const activeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><script>alert(1)</script></svg>';
  for (const field of ['composerIconDark', 'logoDark']) {
    const errors = validateOpenaiListingAssets(listing({ [field]: ASSET_PATH }), assetFiles(activeSvg));
    assert.match(errorText(errors), new RegExp(field));
  }
});

test('listing icon references require canonical contained relative paths', () => {
  const unsafePaths = [
    'assets/dhpk-icon.svg',
    '/assets/dhpk-icon.svg',
    '../outside.svg',
    './assets/../dhpk-icon.svg',
    './assets/%2e%2e/dhpk-icon.svg',
    './assets/dhpk-icon.svg?size=large',
    './assets/dhpk-icon.svg#preview',
    './assets/dhpk-icon.svg\\alias',
    'https://example.test/dhpk-icon.svg',
    './assets/dhpk-icon.svg\u0001',
  ];
  for (const unsafePath of unsafePaths) {
    const errors = validateOpenaiListingAssets(listing({ composerIcon: unsafePath }), assetFiles());
    assert.notStrictEqual(errors.length, 0, unsafePath);
  }
});

test('listing icon references must resolve to an included package file', () => {
  const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), new Map());
  assert.match(errorText(errors), /logo|missing|not found|contained/i);
});

test('listing icon fields reject non-SVG package bytes', () => {
  const errors = validateOpenaiListingAssets(listing({ composerIcon: ASSET_PATH }), assetFiles('not an image'));
  assert.match(errorText(errors), /SVG|XML|image/i);
});

test('listing icon SVG bytes must be valid UTF-8 and no larger than five MiB', () => {
  const invalidUtf8 = Buffer.concat([Buffer.from(SAFE_SVG, 'utf8'), Buffer.from([0xff])]);
  const invalidEncoding = validateOpenaiListingAssets(
    listing({ composerIcon: ASSET_PATH }),
    new Map([[ASSET_PATH.slice(2), invalidUtf8]]),
  );
  assert.match(errorText(invalidEncoding), /UTF-8|encoding/i);

  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 0x20);
  const overLimit = validateOpenaiListingAssets(
    listing({ composerIcon: ASSET_PATH }),
    new Map([[ASSET_PATH.slice(2), oversized]]),
  );
  assert.match(errorText(overLimit), /5\s?MiB|5242880|size|large/i);
});

test('listing icon SVG requires a square viewport with at least 48 pixels', () => {
  const tooSmall = '<svg xmlns="http://www.w3.org/2000/svg" width="47" height="47"><rect width="47" height="47"/></svg>';
  const nonsquare = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48"/></svg>';
  const invalidViewport = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 48"><rect width="64" height="48"/></svg>';
  for (const svg of [tooSmall, nonsquare, invalidViewport]) {
    const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(svg));
    assert.match(errorText(errors), /square|48|dimension|viewBox|viewport/i);
  }

  const viewBoxOnly = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="20"/></svg>';
  assert.deepStrictEqual(validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(viewBoxOnly)), []);
});

test('listing icon SVG rejects active content and external resource loading', () => {
  const hostileSvgs = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" onload="alert(1)"/>',
    '<!DOCTYPE svg [<!ENTITY x "unsafe">]><svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"/>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><foreignObject/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><handler type="application/ecmascript">evil()</handler></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><image href="https://example.test/a.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><style>@import url(https://example.test/a.css);</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><style><g>@import "https://example.invalid/x.css";</g></style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect style="fill:url(https://example.test/a.svg#paint)"/></svg>',
  ];
  for (const svg of hostileSvgs) {
    const errors = validateOpenaiListingAssets(listing({ composerIcon: ASSET_PATH }), assetFiles(svg));
    assert.notStrictEqual(errors.length, 0, svg);
  }
});

test('listing icon SVG rejects malformed XML, duplicate attributes, and multiple roots', () => {
  const malformedSvgs = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" width="48" height="48"/>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"/><svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"/>',
  ];
  for (const svg of malformedSvgs) {
    const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(svg));
    assert.match(errorText(errors), /XML|root|well.?formed|duplicate|attribute/i);
  }
});

test('listing icon SVG rejects comments ending in a hyphen', () => {
  const malformedComment = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><!--x---><rect width="48" height="48"/></svg>';
  const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(malformedComment));
  assert.match(errorText(errors), /XML|comment/i);
});

test('listing icon SVG rejects uppercase X in hexadecimal character references', () => {
  const uppercaseHexEntity = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><title>&#X41;</title></svg>';
  const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(uppercaseHexEntity));
  assert.match(errorText(errors), /XML|entity|reference/i);
});

test('listing icon SVG rejects a literal non-breaking space before the root', () => {
  const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(`\u00a0${SAFE_SVG}`));
  assert.match(errorText(errors), /XML|outside|character|text/i);
});

test('listing icon SVG rejects a literal non-breaking space after the root', () => {
  const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(`${SAFE_SVG}\u00a0`));
  assert.match(errorText(errors), /XML|outside|character|text/i);
});

test('listing icon SVG rejects a character reference outside the root', () => {
  const errors = validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(`&#x20;${SAFE_SVG}`));
  assert.match(errorText(errors), /XML|outside|character|text/i);
});

test('listing icon SVG preserves the four XML whitespace characters outside the root', () => {
  for (const whitespace of [' ', '\t', '\r', '\n']) {
    assert.deepStrictEqual(
      validateOpenaiListingAssets(listing({ logo: ASSET_PATH }), assetFiles(`${whitespace}${SAFE_SVG}${whitespace}`)),
      [],
      `XML whitespace ${JSON.stringify(whitespace)} should remain valid around the root`,
    );
  }
});

test('skills-only listing rejects supplied screenshots', () => {
  const errors = validateOpenaiListingAssets(
    listing({ screenshots: ['./assets/preview.png'] }),
    assetFiles(),
  );
  assert.match(errorText(errors), /screenshot|skills.only|unsupported/i);
});

// --- encoding ---

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

function validFiles() {
  return [
    {
      path: 'plugin.json',
      bytes: Buffer.from(JSON.stringify({
        $schema: SCHEMA,
        name: 'dhpk',
        version: '1.0.0',
        description: 'Portable workflow skills.',
        extensions: {
          'com.openai': {
            interface: {
              displayName: 'DHPK Skills',
              shortDescription: 'Useful workflow skills',
              longDescription: 'A portable collection of useful workflow skills.',
              developerName: 'DHPK Project',
              category: 'Developer Tools',
            },
          },
        },
      })),
      mode: 0o644,
    },
    {
      path: 'skills/flow-guide/SKILL.md',
      bytes: Buffer.from('---\nname: flow-guide\ndescription: Routes workflow requests.\n---\n\nUse the relevant workflow.\n'),
      mode: 0o644,
    },
    {
      path: 'skills/flow-guide/scripts/run.sh',
      bytes: Buffer.from('#!/bin/sh\nexit 0\n'),
      mode: 0o755,
    },
    {
      path: 'docs/caf\u00e9.md',
      bytes: Buffer.from('UTF-8 path.\n'),
      mode: 0o644,
    },
  ];
}

function sortedPaths(files) {
  return files.map(({ path }) => path)
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

test('submission ZIP encoding is deterministic and readable by Python zipfile', () => {
  const first = encodeOpenaiSubmissionZip(validFiles());
  const second = encodeOpenaiSubmissionZip(validFiles());
  assert.deepStrictEqual(first, second);

  const python = [
    'import io, json, stat, sys, zipfile',
    'archive = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
    'infos = archive.infolist()',
    'names = [entry.filename for entry in infos]',
    'assert names == sorted(names, key=lambda value: value.encode("utf-8"))',
    'assert all(entry.compress_type == zipfile.ZIP_STORED for entry in infos)',
    'assert all(entry.date_time == (1980, 1, 1, 0, 0, 0) for entry in infos)',
    'assert archive.testzip() is None',
    'modes = {entry.filename: stat.S_IMODE(entry.external_attr >> 16) for entry in infos}',
    'print(json.dumps({"names": names, "modes": modes}, ensure_ascii=False))',
  ].join('\n');
  const report = JSON.parse(execFileSync('python3', ['-c', python], { input: first, encoding: 'utf8' }));
  assert.deepStrictEqual(report.names, sortedPaths(validFiles()));
  assert.strictEqual(report.modes['skills/flow-guide/scripts/run.sh'], 0o755);
  assert.strictEqual(report.modes['docs/caf\u00e9.md'], 0o644);
});

test('submission ZIP bytes validate through the public bytes API', () => {
  const bytes = encodeOpenaiSubmissionZip(validFiles());
  const result = validateOpenaiSubmissionBytes(bytes, { selectedSkillNames: ['flow-guide'] });
  const expectedDigest = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
  assert.strictEqual(result.archiveDigest, expectedDigest);
  assert.deepStrictEqual(result.extractedFiles.map((entry) => entry.path), sortedPaths(validFiles()));
});

test('submission ZIP encoding rejects unsafe and normalized-colliding paths', () => {
  assert.throws(
    () => encodeOpenaiSubmissionZip({ '../outside.txt': 'escape' }),
    /unsafe|path/i,
  );
  assert.throws(
    () => encodeOpenaiSubmissionZip({ 'docs/Guide.md': 'a', 'docs/guide.md': 'b' }),
    /collid|normaliz/i,
  );
});

run('openai-submission-cli');
