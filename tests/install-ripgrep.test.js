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

// Stubs use bash builtins only, so the private PATH needs nothing else.
const SUDO_STUB = '#!/usr/bin/env bash\nexec "$@"\n';

// Shared by the apt stubs: the archive counts as unavailable when STUB_ARCHIVE
// is dead, or missing while the fallback source file is absent or empty.
const ARCHIVE_UNAVAILABLE = `archive_unavailable() {
  case "\${STUB_ARCHIVE:-present}" in
    dead) return 0 ;;
    cold) read -r updates < "$STUB_DIR/count-update"; [ "$updates" -le "$FAIL_UPDATE_TIMES" ] ;;
    missing) [ -s "$STUB_FALLBACK" ] && return 1 || return 0 ;;
    *) return 1 ;;
  esac
}
`;

const APT_STUB = `#!/usr/bin/env bash
${ARCHIVE_UNAVAILABLE}
sub="$1"
echo "apt-get $*" >> "$STUB_LOG"
counter="$STUB_DIR/count-$sub"
n=0
[ -f "$counter" ] && read -r n < "$counter"
n=$((n + 1))
echo "$n" > "$counter"
limit_var="FAIL_$(echo "$sub" | tr a-z A-Z)_TIMES"
limit="\${!limit_var:-0}"
if [ "$n" -le "$limit" ]; then
  echo "E: simulated $sub failure" >&2
  exit 100
fi
if [ "$sub" = install ] && archive_unavailable; then
  echo "E: Unable to locate package ripgrep" >&2
  exit 100
fi
exit 0
`;

const APT_CACHE_STUB = `#!/usr/bin/env bash
${ARCHIVE_UNAVAILABLE}
echo "apt-cache $*" >> "$STUB_LOG"
if [ "$1" = show ] && archive_unavailable; then
  echo "E: No packages found" >&2
  exit 100
fi
exit 0
`;

function runScript({ rgPresent = false, failUpdate = 0, failInstall = 0, archive = 'present', codename = true } = {}) {
  const dir = fs.realpathSync(makeTempDir('install-ripgrep-'));
  const tools = buildToolsOnlyDir(['bash', 'env', 'sleep', 'tr', 'tee', 'ls']);
  try {
    const stubDir = path.join(dir, 'stubs');
    fs.mkdirSync(stubDir);
    const write = (name, body) => fs.writeFileSync(path.join(stubDir, name), body, { mode: 0o755 });
    write('sudo', SUDO_STUB);
    write('apt-get', APT_STUB);
    write('apt-cache', APT_CACHE_STUB);
    if (rgPresent) write('rg', '#!/usr/bin/env bash\nexit 0\n');
    const aptDir = path.join(dir, 'apt');
    const sourcesDir = path.join(aptDir, 'sources.list.d');
    fs.mkdirSync(sourcesDir, { recursive: true });
    const imageSource = path.join(sourcesDir, 'ubuntu.sources');
    fs.writeFileSync(imageSource, '');
    const fallback = path.join(sourcesDir, 'dhpk-ubuntu-archive.sources');
    const osRelease = path.join(dir, 'os-release');
    fs.writeFileSync(osRelease, codename ? 'NAME="Ubuntu"\nVERSION_CODENAME=resolute\n' : 'NAME="Ubuntu"\n');
    const log = path.join(dir, 'apt.log');
    fs.writeFileSync(log, '');
    const result = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: `${stubDir}:${tools}`,
        STUB_LOG: log,
        STUB_DIR: dir,
        STUB_FALLBACK: fallback,
        STUB_ARCHIVE: archive,
        FAIL_UPDATE_TIMES: String(failUpdate),
        FAIL_INSTALL_TIMES: String(failInstall),
        INSTALL_RIPGREP_WAIT_SECONDS: '0',
        INSTALL_RIPGREP_APT_DIR: aptDir,
        INSTALL_RIPGREP_OS_RELEASE: osRelease,
      },
    });
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      calls,
      fallbackContent: fs.existsSync(fallback) ? fs.readFileSync(fallback, 'utf8') : null,
      imageSourceSize: fs.statSync(imageSource).size,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tools, { recursive: true, force: true });
  }
}

const count = (r, call) => r.calls.filter((c) => c === call).length;

test('rg already present: exits 0 and calls no apt command', () => {
  const r = runScript({ rgPresent: true });
  assert.strictEqual(r.status, 0, r.output);
  assert.deepStrictEqual(r.calls, []);
  assert.strictEqual(r.fallbackContent, null);
});

test('install fails twice then succeeds: exits 0 after three attempts', () => {
  const r = runScript({ failInstall: 2 });
  assert.strictEqual(r.status, 0, r.output);
  assert.strictEqual(count(r, 'apt-get install -y ripgrep'), 3);
  assert.strictEqual(count(r, 'apt-get update'), 3);
  assert.strictEqual(r.fallbackContent, null);
});

test('index update fails once then succeeds: retries and exits 0', () => {
  const r = runScript({ failUpdate: 1, archive: 'cold' });
  assert.strictEqual(r.status, 0, r.output);
  assert.strictEqual(count(r, 'apt-get update'), 2);
  assert.strictEqual(count(r, 'apt-get install -y ripgrep'), 1);
  assert.strictEqual(r.fallbackContent, null);
});

test('every attempt fails: exits non-zero naming ripgrep, attempt count and last command', () => {
  const r = runScript({ failInstall: 99 });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.output, /ripgrep/);
  assert.match(r.output, /3 attempts/);
  assert.match(r.output, /apt-get install -y ripgrep/);
  assert.strictEqual(count(r, 'apt-get update'), 3);
  assert.strictEqual(r.fallbackContent, null);
});

test('archive source missing: adds the fallback source and installs on the next round', () => {
  const r = runScript({ archive: 'missing' });
  assert.strictEqual(r.status, 0, r.output);
  assert.strictEqual(count(r, 'apt-get update'), 2);
  assert.strictEqual(count(r, 'apt-get install -y ripgrep'), 2);
  assert.ok(r.fallbackContent, 'fallback source file must be written');
  assert.match(r.fallbackContent, /^URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\/$/m);
  assert.match(r.fallbackContent, /^Suites: resolute resolute-updates resolute-security$/m);
  assert.match(r.fallbackContent, /^Components: main universe$/m);
  assert.match(r.fallbackContent, /^Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg$/m);
  assert.match(r.output, /::warning::/);
  assert.match(r.output, /apt source state:/);
  assert.strictEqual(r.imageSourceSize, 0, 'the image source file must not be rewritten');
});

test('fallback does not help: fails after four rounds and says so', () => {
  const r = runScript({ archive: 'dead' });
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(count(r, 'apt-get update'), 4);
  assert.strictEqual(count(r, 'apt-cache show ripgrep'), 1);
  assert.match(r.output, /3 attempts/);
  assert.match(r.output, /did not make ripgrep installable/);
});

test('no codename in os-release: no fallback source and the script fails', () => {
  const r = runScript({ archive: 'missing', codename: false });
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(r.fallbackContent, null);
  assert.match(r.output, /no VERSION_CODENAME/);
  assert.strictEqual(count(r, 'apt-get update'), 3);
});

test('failed update with indexed ripgrep warns and installs immediately', () => {
  const r = runScript({ failUpdate: 99 });
  assert.strictEqual(r.status, 0, r.output);
  assert.deepStrictEqual(r.calls, ['apt-get update', 'apt-cache show ripgrep', 'apt-get install -y ripgrep']);
  assert.match(r.output, /::warning::.*apt-get update failed/);
  assert.strictEqual(r.fallbackContent, null);
});

test('failed install after failed update names the install command', () => {
  const r = runScript({ failUpdate: 99, failInstall: 99 });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.output, /last failing command: sudo apt-get install -y ripgrep/);
  assert.strictEqual(count(r, 'apt-cache show ripgrep'), 3);
  assert.strictEqual(r.fallbackContent, null);
});

test('an update failure does not trigger the fallback', () => {
  const r = runScript({ failUpdate: 99, archive: 'dead' });
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(count(r, 'apt-get update'), 3);
  assert.strictEqual(count(r, 'apt-cache show ripgrep'), 3);
  assert.strictEqual(count(r, 'apt-get install -y ripgrep'), 0);
  assert.strictEqual(r.fallbackContent, null);
});

test('composite action calls the script and holds no inline apt command', () => {
  const action = fs.readFileSync(ACTION, 'utf8');
  assert.ok(action.includes('scripts/ci/install-ripgrep.sh'));
  assert.ok(!action.includes('apt-get'));
});

run('install-ripgrep');
