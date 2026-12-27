'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-ripgrep.sh');
const ACTION = path.join(ROOT, '.github', 'actions', 'setup-dhpk-test-env', 'action.yml');

// Writes the archive that STUB_ARCHIVE names to the path after -o, as curl does.
const CURL_STUB = `#!/usr/bin/env bash
echo "curl $*" >> "$STUB_LOG"
[ "$STUB_CURL_STATUS" = 0 ] || { echo "curl: simulated failure" >&2; exit "$STUB_CURL_STATUS"; }
while [ "$1" != -o ]; do shift; done
cp "$STUB_ARCHIVE" "$2"
`;
const SUDO_STUB = '#!/usr/bin/env bash\necho "sudo $*" >> "$STUB_LOG"\n[ "$1" = install ] && cp "$4" "$STUB_BIN/rg"\n';

function pinned() {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  return { version: /^version="([^"]+)"$/m.exec(source)[1], sha256: /^sha256="([0-9a-f]{64})"$/m.exec(source)[1] };
}

function runScript({ rgPresent = false, curlStatus = 0, trustArchive = false, reportedVersion = pinned().version } = {}) {
  const dir = fs.realpathSync(makeTempDir('install-ripgrep-'));
  const tools = buildToolsOnlyDir(['bash', 'env', 'cp', 'rm', 'mktemp', 'tar', 'gzip', 'sha256sum']);
  try {
    const bin = path.join(dir, 'bin');
    const name = `ripgrep-${pinned().version}-x86_64-unknown-linux-musl`;
    fs.mkdirSync(path.join(dir, name));
    fs.mkdirSync(bin);
    const write = (file, body) => fs.writeFileSync(file, body, { mode: 0o755 });
    write(path.join(dir, name, 'rg'), `#!/usr/bin/env bash\necho "ripgrep ${reportedVersion} (rev 0)"\n`);
    const archive = path.join(dir, 'archive.tar.gz');
    assert.strictEqual(spawnSync('tar', ['-czf', archive, '-C', dir, name]).status, 0);
    write(path.join(bin, 'curl'), CURL_STUB);
    write(path.join(bin, 'sudo'), SUDO_STUB);
    // The fixture archive cannot have the pinned hash, so only the success path replaces the hash check.
    if (trustArchive) write(path.join(bin, 'sha256sum'), '#!/usr/bin/env bash\nread -r line\necho "sha256sum $line" >> "$STUB_LOG"\n');
    if (rgPresent) write(path.join(bin, 'rg'), '#!/usr/bin/env bash\nexit 0\n');
    const temp = path.join(dir, 'tmp');
    fs.mkdirSync(temp);
    const log = path.join(dir, 'calls.log');
    fs.writeFileSync(log, '');
    const result = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${tools}`, TMPDIR: temp, STUB_LOG: log, STUB_BIN: bin, STUB_ARCHIVE: archive, STUB_CURL_STATUS: String(curlStatus) },
    });
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
      leftovers: fs.readdirSync(temp),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tools, { recursive: true, force: true });
  }
}

const installs = (r) => r.calls.filter((call) => call.startsWith('sudo install'));

test('rg already present: exits 0 and downloads nothing', () => {
  const r = runScript({ rgPresent: true });
  assert.strictEqual(r.status, 0, r.output);
  assert.deepStrictEqual(r.calls, []);
});

test('installs the pinned version after a hash check and leaves no temporary file', () => {
  const { version, sha256 } = pinned();
  const r = runScript({ trustArchive: true });
  assert.strictEqual(r.status, 0, r.output);
  assert.match(r.calls[0], new RegExp(`^curl .*--retry .*/releases/download/${version.replace(/\./g, '\\.')}/ripgrep-`));
  assert.ok(r.calls[1].startsWith(`sha256sum ${sha256}  `), r.calls[1]);
  assert.strictEqual(installs(r).length, 1);
  assert.deepStrictEqual(r.leftovers, []);
});

test('an archive with another hash is refused before anything is installed', () => {
  const r = runScript();
  assert.notStrictEqual(r.status, 0);
  assert.deepStrictEqual(installs(r), []);
  assert.deepStrictEqual(r.leftovers, []);
});

test('a failed download fails the script and installs nothing', () => {
  const r = runScript({ curlStatus: 22 });
  assert.strictEqual(r.status, 22, r.output);
  assert.deepStrictEqual(installs(r), []);
});

test('an installed rg that reports another version fails the script', () => {
  const r = runScript({ trustArchive: true, reportedVersion: '0.0.1' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.output, /expected ripgrep/);
});

test('composite action calls the script and holds no inline install command', () => {
  const action = fs.readFileSync(ACTION, 'utf8');
  assert.ok(action.includes('scripts/ci/install-ripgrep.sh'));
  assert.ok(!/apt-get|curl/.test(action));
});

run('install-ripgrep');
