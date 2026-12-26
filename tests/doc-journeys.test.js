'use strict';

// Stub clients only: no real AGY, no network and no real home.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'maintainer', 'doc-journeys.js');
const AGY_UPDATE = 'agy plugin uninstall dhpk && agy plugin install dist/plugin';

// The checkout holds a file with its version; `git pull` moves it to 9.9.9.
const GIT = `#!/usr/bin/env bash
case "$*" in
  *"clone -q"*) mkdir checkout ;;
  *"reset -q --hard v"*) printf '%s' "\${@: -1}" | tr -d v > checkout/version ;;
  pull) printf 9.9.9 > version ;;
esac
`;
const AGY = `#!/usr/bin/env bash
case "$2" in
  install) cp version "$HOME/installed" ;;
  uninstall) rm "$HOME/installed" ;;
  list) [ -e "$HOME/installed" ] && echo "- dhpk (enabled, $(cat "$HOME/installed"))"; env | grep -c SECRET_TOKEN ;;
esac
exit 0
`;

// Claude Code always loads dhpk here; the removal of Grok Build depends on the stub.
const CLAUDE = '#!/usr/bin/env bash\n[ "$2" = list ] && printf "  ❯ dhpk@dhpk\\n    Version: 9.9.9\\n    Status: ✔ enabled\\n"\nexit 0\n';
const grokStub = (uninstall) => `#!/usr/bin/env bash
case "$2" in
  install) touch "$HOME/grok" ;;
  uninstall) ${uninstall} ;;
  list) [ -e "$HOME/grok" ] && echo "  p-1: dhpk [local]" ;;
esac
exit 0
`;
const GROK_GUIDE = 'grok plugin marketplace add hmj1026/dhpk\ngrok plugin install dhpk --trust\ngrok plugin uninstall dhpk';

const agyJourney = (command, stubs = { git: GIT, agy: AGY }) => journey('agy-update', command, stubs);
const grokJourney = (stubs) => journey('grok-beside-claude', GROK_GUIDE, stubs);

function journey(id, command, stubs) {
  const dir = makeTempDir('dhpk-doc-journeys-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(stubs)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  if (command) fs.writeFileSync(path.join(dir, 'README.md'), `# x\n\n\`\`\`bash\n${command}   # update\n\`\`\`\n`);
  return spawnSync(process.execPath, [SCRIPT, '--journey', id, '--guides', dir], {
    encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: '/nonexistent', SECRET_TOKEN: 'x' },
  });
}

test('a continued command is joined, and text outside of a fence is no command', () => {
  const done = agyJourney(`git pull && \\\n  ${AGY_UPDATE}\n\`\`\`\n\n${AGY_UPDATE}\n\n\`\`\`bash\necho`);
  assert.strictEqual(done.status, 0, done.stdout + done.stderr);
});

test('an update command that takes the new version passes', () => {
  const done = agyJourney(`git pull && ${AGY_UPDATE}`);
  assert.strictEqual(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /^PASS: AGY loads/);
});

test('an update command that reinstalls the old version fails and is named with its guide', () => {
  const done = agyJourney(AGY_UPDATE);
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.ok(done.stdout.includes(`FAIL: AGY loads a new version after the update\n  README.md: ${AGY_UPDATE}\n    exit status 0:`), done.stdout);
});

test('a guide without the command fails', () => {
  const done = agyJourney('echo nothing');
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stdout, /README\.md: the guide gives no such command/);
});

test('a missing guide file fails and is named', () => {
  const done = agyJourney(null);
  assert.strictEqual(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stdout, /README\.md: the guide gives no such command/);
});

test('a Grok Build removal passes only when Grok Build no longer lists dhpk', () => {
  const works = grokJourney({ claude: CLAUDE, grok: grokStub('rm "$HOME/grok"') });
  assert.strictEqual(works.status, 0, works.stdout + works.stderr);
  const refused = grokJourney({ claude: CLAUDE, grok: grokStub('echo refused by the client; exit 1') });
  assert.strictEqual(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^FAIL: Grok Build removes dhpk[^]*exit status 1: refused by the client/m);
});

test('a missing client is UNAVAILABLE and never FAIL', () => {
  for (const done of [grokJourney({ claude: CLAUDE }), journey('checkout-install', 'bash scripts/install.sh --non-interactive --yes', { git: GIT })]) {
    assert.strictEqual(done.status, 2, done.stdout + done.stderr);
    assert.match(done.stdout, /^UNAVAILABLE: .*preparation failed: \w+ --version/);
  }
});

test('a client that cannot prepare the old version is UNAVAILABLE and never PASS', () => {
  const done = agyJourney(AGY_UPDATE, { git: GIT, agy: '#!/usr/bin/env bash\nexit 127\n' });
  assert.strictEqual(done.status, 2, done.stdout + done.stderr);
  assert.match(done.stdout, /^UNAVAILABLE: agy-update \(preparation failed: agy plugin install/);
});

test('no variable of the caller reaches a client', () => {
  const leak = AGY.replace('list) ', 'list) [ -z "$SECRET_TOKEN" ] || exit 1; ');
  assert.strictEqual(agyJourney(`git pull && ${AGY_UPDATE}`, { git: GIT, agy: leak }).status, 0);
});

test('an unknown option, journey or tag is a usage error', () => {
  for (const args of [['--nope', 'x'], ['--journey', 'nope'], ['--from', 'main'], ['--guides']]) {
    const done = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.strictEqual(done.status, 64, args.join(' '));
    assert.match(done.stderr, /usage: doc-journeys\.js/);
  }
});

run('doc-journeys');
