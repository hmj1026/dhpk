'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { test, run, assert } = require('./_lib/tinytest');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-ripgrep.sh');
const ACTION = path.join(ROOT, '.github', 'actions', 'setup-dhpk-test-env', 'action.yml');

// Stubs use bash builtins only, so the private PATH needs nothing else.
const SUDO_STUB = '#!/usr/bin/env bash\nexec "$@"\n';
const APT_STUB = `#!/usr/bin/env bash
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
exit 0
`;

function runScript({ rgPresent = false, failUpdate = 0, failInstall = 0 } = {}) {
  const dir = fs.realpathSync(makeTempDir('install-ripgrep-'));
  const tools = buildToolsOnlyDir(['bash', 'env', 'sleep', 'tr']);
  try {
    const stubDir = path.join(dir, 'stubs');
    fs.mkdirSync(stubDir);
    const write = (name, body) => fs.writeFileSync(path.join(stubDir, name), body, { mode: 0o755 });
    write('sudo', SUDO_STUB);
    write('apt-get', APT_STUB);
    if (rgPresent) write('rg', '#!/usr/bin/env bash\nexit 0\n');
    const log = path.join(dir, 'apt.log');
    fs.writeFileSync(log, '');
    const result = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: `${stubDir}:${tools}`,
        STUB_LOG: log,
        STUB_DIR: dir,
        FAIL_UPDATE_TIMES: String(failUpdate),
        FAIL_INSTALL_TIMES: String(failInstall),
        INSTALL_RIPGREP_WAIT_SECONDS: '0',
      },
    });
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tools, { recursive: true, force: true });
  }
}

test('rg already present: exits 0 and calls no apt command', () => {
  const r = runScript({ rgPresent: true });
  assert.strictEqual(r.status, 0, r.output);
  assert.deepStrictEqual(r.calls, []);
});

test('install fails twice then succeeds: exits 0 after three attempts', () => {
  const r = runScript({ failInstall: 2 });
  assert.strictEqual(r.status, 0, r.output);
  assert.strictEqual(r.calls.filter((c) => c === 'apt-get install -y ripgrep').length, 3);
  assert.strictEqual(r.calls.filter((c) => c === 'apt-get update').length, 3);
});

test('index update fails once then succeeds: retries and exits 0', () => {
  const r = runScript({ failUpdate: 1 });
  assert.strictEqual(r.status, 0, r.output);
  assert.strictEqual(r.calls.filter((c) => c === 'apt-get update').length, 2);
  assert.strictEqual(r.calls.filter((c) => c === 'apt-get install -y ripgrep').length, 1);
});

test('every attempt fails: exits non-zero naming ripgrep, attempt count and last command', () => {
  const r = runScript({ failInstall: 99 });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.output, /ripgrep/);
  assert.match(r.output, /3 attempts/);
  assert.match(r.output, /apt-get install -y ripgrep/);
  assert.strictEqual(r.calls.filter((c) => c === 'apt-get update').length, 3);
});

test('composite action calls the script and holds no inline apt command', () => {
  const action = fs.readFileSync(ACTION, 'utf8');
  assert.ok(action.includes('scripts/ci/install-ripgrep.sh'));
  assert.ok(!action.includes('apt-get'));
});

run('install-ripgrep');
