'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pollUntil, hasContent } = require('./_lib/poll-until');
const utils = require('../scripts/lib/runner-utils');

// --- dhpk run ---

const cli = path.resolve(__dirname, '../bin/dhpk');
const argv = ['bash', '-c', 'exit 37', '--', 'two words', ''];
const policy = {
  version: 1, protected: ['locked'], writable: ['out/**'], read: ['~/cache/**'],
  env: ['BOTH', 'REPO'], capabilities: ['build'], network: [],
};
const profile = {
  version: 1, network: [], env: ['BOTH', 'LOCAL'],
  capabilities: { build: { worker: { cache: '~/cache' } } },
};
const write = (name, value) => fs.writeFileSync(name, JSON.stringify(value));

function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-srt-'));
  try {
    const cwd = root + '/repo';
    const home = root + '/home';
    const config = home + '/.config/agent-safety/profile.json';
    const bin = root + '/bin';
    for (const dir of [cwd + '/out', path.dirname(config), home + '/cache', bin]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const env = { HOME: home, PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/bin:/bin',
      BOTH: 'yes', REPO: 'no', LOCAL: 'no' };
    const git = (...args) => {
      const r = spawnSync('git', args, { cwd, env });
      assert.strictEqual(r.status, 0, String(r.stderr));
    };
    write(config, profile);
    const file = cwd + '/.agent-safety.json';
    write(file, policy);
    git('init', '-q');
    git('add', '.agent-safety.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    const marker = root + '/started';
    const shim = bin + '/srt';
    fs.writeFileSync(shim, [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'const marker = ' + JSON.stringify(marker) + ';',
      'fs.writeFileSync(marker, "started");',
      'const settings = JSON.parse(fs.readFileSync(args[1]));',
      'const mode = fs.statSync(args[1]).mode & 0o777;',
      'fs.writeFileSync(marker, JSON.stringify({args, settings, mode, env: process.env}));',
      'process.exit(37);',
    ].join('\n'), { mode: 0o700 });
    const launch = (args = ['--', ...argv], extra = {}, dir = cwd) =>
      spawnSync(cli, ['run', ...args], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 30000 });
    const refused = (pattern, ...args) => {
      const r = launch(...args);
      assert.ok(r.status > 0, r.error || r.stderr);
      assert.ok(!fs.existsSync(marker), 'srt launched');
      assert.match(r.stderr, pattern);
    };
    fn({ root, cwd, home, file, config, shim, marker, git, launch, refused });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Simulate a change between projection and launch without changing host /tmp.
function preload(root, code) {
  const name = root + '/hook.cjs';
  fs.writeFileSync(name, 'const fs = require("node:fs");\n' + code);
  return { NODE_OPTIONS: '--require=' + name };
}

test('refuses override, missing separator and empty command', () => fixture(({ refused }) => {
  for (const args of [['--settings', 'bad', '--', 'true'], ['true'], ['--']]) refused(/usage: dhpk run/, args);
}));

test('missing srt never runs the command', () => fixture(({ refused, shim, marker }) => {
  fs.unlinkSync(shim);
  refused(/srt.*PATH/, ['--', 'touch', marker]);
}));

test('linked worktree requires independent clone', () => fixture(({ root, git, refused }) => {
  git('worktree', 'add', '--detach', root + '/linked');
  refused(/independent clone/, undefined, {}, root + '/linked');
}));

test('L1 exits 1 and 2 both stop launch', () => fixture(({ cwd, refused }) => {
  write(cwd + '/locked', 'fixture');
  refused(/check paths.*1/);
  fs.unlinkSync(cwd + '/locked');
  fs.symlinkSync('loop', cwd + '/loop');
  refused(/check paths.*2/);
}));

if (fs.existsSync('/tmp/claude') || fs.existsSync('/private/tmp/claude')) {
  test('existing implicit path refuses', () => fixture(({ refused }) => refused(/tmp\/claude/)));
  console.log('SKIP - projection requires absent /tmp/claude and /private/tmp/claude');
} else {
  test('fresh private settings, agent grants, argv, environment and exit code', () =>
    fixture(({ file, launch, marker, home, cwd }) => {
      const invoke = (...flags) => {
        const r = launch([...flags, '--', ...argv]);
        assert.strictEqual(r.status, 37, r.stderr);
        return JSON.parse(fs.readFileSync(marker));
      };
      const { args, settings, env, mode } = invoke('--agent', 'worker');
      assert.deepStrictEqual(args, ['--settings', args[1], '--', ...argv]);
      assert.ok(args[1].startsWith(home + '/.local/state/'));
      assert.strictEqual(mode, 0o600);
      assert.deepStrictEqual(settings.filesystem.allowWrite, [cwd + '/out', home + '/cache']);
      assert.deepStrictEqual(Object.keys(env).sort(), ['BOTH', 'HOME', 'PATH']);
      assert.strictEqual(env.BOTH, 'yes');
      write(file, { ...policy, protected: ['new'] });
      const next = invoke().settings.filesystem;
      assert.deepStrictEqual(next.allowWrite, [cwd + '/out']);
      assert.ok(next.denyRead.some(entry => entry.path === cwd + '/new'));
    }));

  test('projector refusal and writable state alias stop launch', () =>
    fixture(({ file, home, cwd, refused }) => {
      write(file, { ...policy, protected: ['**/*.pem'] });
      refused(/\.pem/);
      write(file, policy);
      fs.symlinkSync(cwd + '/out', home + '/.local');
      refused(/state|writable/);
      assert.deepStrictEqual(fs.readdirSync(cwd + '/out'), []);
    }));

  test('srt receives only granted names and defaults despite NODE_V8_COVERAGE', () =>
    fixture(({ root, launch, marker }) => {
      const r = launch(undefined, { NODE_V8_COVERAGE: root + '/coverage' });
      assert.strictEqual(r.status, 37, r.stderr);
      const { env } = JSON.parse(fs.readFileSync(marker));
      assert.deepStrictEqual(Object.keys(env).sort(), ['BOTH', 'HOME', 'PATH']);
    }));

  for (const fault of ['missing', 'empty', 'invalid', 'trailing LF', 'late']) {
    test('refuses before exec for ' + fault, () => fixture(({ root, refused }) => {
      const hook = preload(root, [
        'const write = fs.writeFileSync;',
        'fs.writeFileSync = (name, data, opts) => {',
        '  write(name, data, opts);',
        fault === 'late' ? '  const stat = fs.lstatSync; fs.lstatSync = (p,o) => p === "/tmp/claude" ? {} : stat(p,o);'
          : fault === 'missing' ? '  fs.unlinkSync(name);'
            : fault === 'trailing LF' ? '  write(name, "\\n", { flag: "a" });'
              : '  write(name, ' + JSON.stringify(fault === 'empty' ? '' : '{') + ');',
        '};',
      ].join('\n'));
      refused(fault === 'late' ? /tmp\/claude/ : /settings/, undefined, hook);
    }));
  }

  const crypto = require('node:crypto');
  const { spawn } = require('node:child_process');
  let cachedPem;
  const getPem = () => {
    if (cachedPem === undefined) {
      cachedPem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs8', format: 'pem' });
    }
    return cachedPem;
  };
  // The launcher blocks on spawnSync, so the loopback stub runs in its own process.
  const stubCode = [
    'const http = require("node:http");',
    'const s = http.createServer((q, r) => { q.resume(); q.on("end", () => r.writeHead(201)',
    '  .end(JSON.stringify({ token: "stub-token", expires_at: "2099-01-01T00:00:00Z" }))); });',
    's.listen(0, "127.0.0.1", () => require("node:fs").writeFileSync(process.argv[1], String(s.address().port)));',
  ].join('\n');
  const withStub = (root, fn) => {
    const portFile = root + '/port';
    const child = spawn(process.execPath, ['-e', stubCode, portFile], { stdio: 'ignore' });
    try {
      assert.ok(pollUntil(() => hasContent(portFile)), 'the token stub did not start');
      fn('http://127.0.0.1:' + fs.readFileSync(portFile, 'utf8'));
    } finally {
      child.kill();
    }
  };
  const grant = (ctx, profileNames) => {
    write(ctx.config, { ...profile, env: [...profile.env, ...profileNames] });
    write(ctx.file, { ...policy, env: [...policy.env, 'GH_TOKEN', 'GITHUB_TOKEN'] });
    ctx.git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
    const key = ctx.root + '/key';
    fs.writeFileSync(key, getPem(), { mode: 0o600 });
    return {
      GH_TOKEN: 'parent-gh', GITHUB_TOKEN: 'parent-github',
      DHPK_AGENT_APP_ID: '123', DHPK_AGENT_APP_INSTALLATION_ID: '456', DHPK_AGENT_APP_KEY_FILE: key,
    };
  };

  test('granted GH_TOKEN is minted from the loopback stub and replaces parent tokens', () => fixture(ctx => {
    const extra = grant(ctx, ['GH_TOKEN', 'GITHUB_TOKEN']);
    withStub(ctx.root, url => {
      const r = ctx.launch(undefined, { ...extra, DHPK_AGENT_APP_API_URL: url });
      assert.strictEqual(r.status, 37, r.stderr);
      const { env } = JSON.parse(fs.readFileSync(ctx.marker));
      console.log('child env GH_TOKEN=' + env.GH_TOKEN + ' GITHUB_TOKEN=' + env.GITHUB_TOKEN);
      assert.strictEqual(env.GH_TOKEN, 'stub-token');
      assert.ok(!('GITHUB_TOKEN' in env));
      assert.deepStrictEqual(Object.keys(env).sort(), ['BOTH', 'GH_TOKEN', 'HOME', 'PATH']);
      assert.ok(!JSON.stringify(env).includes('parent-') && !JSON.stringify(env).includes('DHPK_AGENT_APP'));
    });
  }));

  test('GH_TOKEN absent from the profile env list mints nothing and copies no parent token', () => fixture(ctx => {
    const extra = grant(ctx, []);
    const r = ctx.launch(undefined, { ...extra, DHPK_AGENT_APP_KEY_FILE: ctx.root + '/absent', DHPK_AGENT_APP_API_URL: 'http://127.0.0.1:1' });
    assert.strictEqual(r.status, 37, r.stderr);
    const { env } = JSON.parse(fs.readFileSync(ctx.marker));
    console.log('child env keys=' + Object.keys(env).sort().join(','));
    assert.deepStrictEqual(Object.keys(env).sort(), ['BOTH', 'HOME', 'PATH']);
  }));

  test('missing key file exits 2 before srt with empty stdout', () => fixture(ctx => {
    const extra = grant(ctx, ['GH_TOKEN']);
    const r = ctx.launch(undefined, { ...extra, DHPK_AGENT_APP_KEY_FILE: ctx.root + '/absent' });
    console.log('missing key: status=' + r.status + ' stdout=' + JSON.stringify(r.stdout));
    assert.strictEqual(r.status, 2, r.stderr);
    assert.strictEqual(r.stdout, '');
    assert.ok(!fs.existsSync(ctx.marker), 'srt launched');
  }));

  test('delivery gate never reads the App key file', () => {
    assert.ok(!/DHPK_AGENT_APP_KEY_FILE/.test(fs.readFileSync(path.resolve(__dirname, '../scripts/maintainer/delivery-gate.js'), 'utf8')));
  });

  const srt = (process.env.PATH || '').split(':').map(dir => path.join(dir, 'srt')).find(p => fs.existsSync(p));
  if (!srt) console.log('SKIP - srt unavailable on PATH');
  else if (spawnSync('unshare', ['-Ur', 'true']).status !== 0) console.log('SKIP - user namespaces unavailable');
  else test('live srt preserves argv and denies attempted protected read and outside write', () =>
    fixture(({ cwd, config, launch, shim }) => {
      fs.unlinkSync(shim);
      const runtimeRead = ['/usr', '/lib', '/lib64', '/bin', '/sbin', path.resolve(fs.realpathSync(srt), '../..'),
        path.resolve(process.execPath, '../..')].filter(p => fs.existsSync(p));
      write(config, { ...profile, runtimeRead, env: [...profile.env, 'LD_LIBRARY_PATH'] });
      // HEAD inventory is clean. The live policy protects this synthetic file.
      write(cwd + '/canary', 'synthetic');
      write(cwd + '/.agent-safety.json', { ...policy, protected: ['canary'], env: ['LD_LIBRARY_PATH'] });
      const script = [
        'printf "<%s>\\n" "$@"',
        'echo read-attempt; if cat canary; then exit 11; fi',
        'echo write-attempt; if echo bad > forbidden; then exit 12; fi',
        'exit 37',
      ].join('\n');
      const r = launch(['--', 'bash', '-c', script, 'test', '--', 'two words', ''],
        { PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH });
      assert.strictEqual(r.status, 37, r.stderr);
      assert.strictEqual(r.stdout, '<-->\n<two words>\n<>\nread-attempt\nwrite-attempt\n');
      assert.match(r.stderr, /canary.*(Permission denied|Operation not permitted|No such file)/);
      assert.match(r.stderr, /forbidden.*(Read-only|Permission denied)/);
      assert.ok(!fs.existsSync(cwd + '/forbidden'));
    }));
}

// --- runner utils ---

// Unit coverage for scripts/lib/runner-utils.js — the shared helper module used
// by the Skill-local precommit/verify runners. Focuses on the pure/sync helpers
// plus a couple of process-spawning ones (runCapture, gitRepoRoot) exercised
// against real, harmless commands.

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'utils-test-'));
}

test('safeSlug normalizes whitespace/specials and truncates to 80 chars', () => {
  assert.strictEqual(utils.safeSlug('Hello  World!!'), 'Hello-World');
  assert.strictEqual(utils.safeSlug('  --leading-- '), 'leading');
  assert.strictEqual(utils.safeSlug('').length, 0);
  const long = utils.safeSlug('a'.repeat(200));
  assert.ok(long.length <= 80);
});

test('sha1 is deterministic and matches known digest', () => {
  const h = utils.sha1('hello');
  assert.strictEqual(h, 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d');
  assert.strictEqual(utils.sha1('hello'), h);
});

test('nowISO returns a canonical UTC ISO-8601 timestamp', () => {
  const s = utils.nowISO();
  assert.match(s, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.strictEqual(new Date(s).toISOString(), s);
});

test('ensureDir/writeText/writeJson/appendLog round-trip through the filesystem', () => {
  const tmp = mkTmp();
  try {
    const textDir = path.join(tmp, 'nested', 'direct');
    utils.ensureDir(textDir);
    assert.ok(fs.statSync(textDir).isDirectory());
    const textPath = path.join(textDir, 'message.txt');
    utils.writeText(textPath, 'round trip\n');
    assert.strictEqual(fs.readFileSync(textPath, 'utf8'), 'round trip\n');

    const jsonPath = path.join(tmp, 'nested', 'data.json');
    utils.writeJson(jsonPath, { a: 1 });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(jsonPath, 'utf8')), { a: 1 });

    const logPath = path.join(tmp, 'log.txt');
    utils.appendLog(logPath, 'line1\n');
    utils.appendLog(logPath, 'line2\n');
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), 'line1\nline2\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('appendLog reports an unwritable path once on stderr without throwing', () => {
  const logPath = path.join(os.tmpdir(), `utils-test-missing-${process.pid}`, 'log.txt');
  const writes = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    assert.doesNotThrow(() => utils.appendLog(logPath, 'x'));
    assert.doesNotThrow(() => utils.appendLog(logPath, 'y'));
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.strictEqual(writes.length, 1, `expected one warning, got ${JSON.stringify(writes)}`);
  assert.match(writes[0], /appendLog failed/);
  assert.ok(writes[0].includes(logPath), writes[0]);
  assert.match(writes[0], /ENOENT/);
});

test('tailLinesFromFile returns the last N lines only', () => {
  const tmp = mkTmp();
  try {
    const p = path.join(tmp, 'big.log');
    const lines = Array.from({ length: 10 }, (_, i) => `line${i}`);
    fs.writeFileSync(p, lines.join('\n'));
    const tail = utils.tailLinesFromFile(p, 3);
    assert.strictEqual(tail, 'line7\nline8\nline9');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tailLinesFromFile returns empty string for a missing file', () => {
  assert.strictEqual(utils.tailLinesFromFile('/no/such/file.log'), '');
});

test('tailLinesFromFile closes the fd and returns empty string when readSync throws', () => {
  const tmp = mkTmp();
  const p = path.join(tmp, 'a.log');
  fs.writeFileSync(p, 'one\ntwo\n');
  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  const origClose = fs.closeSync;
  const opened = [];
  const closed = [];
  fs.openSync = (...args) => {
    const fd = origOpen.apply(fs, args);
    opened.push(fd);
    return fd;
  };
  fs.readSync = () => {
    throw new Error('simulated read failure');
  };
  fs.closeSync = fd => {
    closed.push(fd);
    return origClose.call(fs, fd);
  };
  let result;
  try {
    result = utils.tailLinesFromFile(p, 3);
  } finally {
    fs.openSync = origOpen;
    fs.readSync = origRead;
    fs.closeSync = origClose;
    for (const fd of opened) {
      if (!closed.includes(fd)) origClose.call(fs, fd);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.strictEqual(result, '');
  assert.strictEqual(opened.length, 1);
  assert.deepStrictEqual(closed, opened);
});

test('stripAnsi removes color escape codes', () => {
  assert.strictEqual(utils.stripAnsi('[32mPASS[0m'), 'PASS');
});

test('testStdoutFilter keeps FAIL/summary lines, drops individual PASS lines', () => {
  assert.strictEqual(utils.testStdoutFilter('  PASS src/foo.test.js'), false);
  assert.strictEqual(utils.testStdoutFilter('  FAIL src/foo.test.js'), true);
  assert.strictEqual(utils.testStdoutFilter('Tests:  1 passed'), true);
  assert.strictEqual(utils.testStdoutFilter('some other line'), true);
});

test('detectPackageManager picks pnpm/yarn/npm based on lockfile presence', () => {
  const tmp = mkTmp();
  try {
    assert.strictEqual(utils.detectPackageManager(tmp), 'npm');
    fs.writeFileSync(path.join(tmp, 'yarn.lock'), '');
    assert.strictEqual(utils.detectPackageManager(tmp), 'yarn');
    fs.writeFileSync(path.join(tmp, 'pnpm-lock.yaml'), '');
    assert.strictEqual(utils.detectPackageManager(tmp), 'pnpm');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readPackageJson/hasScript read scripts and return null/false on missing file', () => {
  const tmp = mkTmp();
  try {
    assert.strictEqual(utils.readPackageJson(tmp), null);
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    const pkg = utils.readPackageJson(tmp);
    assert.ok(utils.hasScript(pkg, 'test'));
    assert.ok(!utils.hasScript(pkg, 'lint'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pmCommand builds the right argv per package manager', () => {
  assert.deepStrictEqual(utils.pmCommand('yarn', 'test'), ['yarn', ['test']]);
  assert.deepStrictEqual(utils.pmCommand('pnpm', 'test'), ['pnpm', ['test']]);
  assert.deepStrictEqual(utils.pmCommand('npm', 'test', ['--foo']), ['npm', ['run', 'test', '--', '--foo']]);
});

test('runCapture resolves stdout/code for a real command', async () => {
  const r = await utils.runCapture('node', ['-e', 'console.log("hi")']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), 'hi');
});

test('runCapture resolves code=127 for a nonexistent binary (no throw)', async () => {
  const r = await utils.runCapture('no-such-binary-xyz', []);
  assert.strictEqual(r.code, 127);
});

test('gitRepoRoot resolves to the real repo root when run inside it', async () => {
  const root = await utils.gitRepoRoot();
  assert.ok(root && fs.existsSync(path.join(root, '.git')), `unexpected root: ${root}`);
});

run('dhpk-run');
