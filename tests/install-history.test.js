'use strict';

const { test, run, assert } = require('./_lib/tinytest');

// TDD suite for #1588: user-local, append-only, de-identified Install History
// JSONL logging across installation lifecycle entrypoints.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');

const ROOT = path.join(__dirname, '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const DHPK_INSTALL = path.join(ROOT, 'scripts', 'dhpk-install.js');
const ASSETS_SH = path.join(ROOT, 'scripts', 'setup', 'install-assets.sh');
const INSTALL_SH = path.join(ROOT, 'scripts', 'install.sh');

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function makeRestrictedBin(tools, extraFiles = {}) {
  const bin = makeTempDir('dhpk-history-bin-');
  const search = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of tools) {
    let resolved = null;
    for (const dir of search) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          resolved = fs.realpathSync(candidate);
          break;
        }
      } catch (_) { /* try next */ }
    }
    assert.ok(resolved, `required tool unavailable for restricted PATH: ${name}`);
    fs.symlinkSync(resolved, path.join(bin, name));
  }
  for (const [name, content] of Object.entries(extraFiles)) {
    const dest = path.join(bin, name);
    fs.writeFileSync(dest, content, { mode: 0o755 });
  }
  return bin;
}

function assertDeidentifiedRecord(record, { rawPaths = [], secrets = [], usernames = [] } = {}) {
  assert.strictEqual(record.schema, 'dhpk.install-history.v1');
  assert.match(record.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
  assert.strictEqual(typeof record.surface, 'string');
  assert.strictEqual(typeof record.action, 'string');
  assert.ok(record.scope === null || typeof record.scope === 'string');
  assert.ok(record.sourceVersion === null || typeof record.sourceVersion === 'string');
  assert.strictEqual(typeof record.exitCode, 'number');
  assert.strictEqual(typeof record.verdict, 'string');
  assert.ok(Array.isArray(record.reasonCodes));
  assert.ok(record.versions && typeof record.versions === 'object');
  assert.ok(record.versions.before && typeof record.versions.before === 'object');
  assert.ok(record.versions.after && typeof record.versions.after === 'object');
  if (record.projectId !== null) {
    assert.match(record.projectId, /^sha256:[a-f0-9]{64}$/);
  }
  const serialized = JSON.stringify(record);
  for (const raw of rawPaths) {
    if (raw) assert.strictEqual(serialized.includes(raw), false, `record leaked raw path: ${raw}`);
  }
  for (const secret of secrets) {
    if (secret) assert.strictEqual(serialized.includes(secret), false, `record leaked secret: ${secret}`);
  }
  for (const name of usernames) {
    if (name) assert.strictEqual(serialized.includes(name), false, `record leaked username: ${name}`);
  }
}

test('install-history module resolves XDG default, DHPK_INSTALL_HISTORY_FILE override, and opt-out', () => {
  const history = require('../scripts/lib/install-history');
  const root = makeTempDir('dhpk-hist-unit-');
  const xdgState = path.join(root, 'xdg-state');
  const customFile = path.join(root, 'custom', 'history.jsonl');
  const fakeHome = path.join(root, 'Users', 'alice_secret_user');

  assert.strictEqual(
    history.resolveHistoryFile({ HOME: fakeHome }),
    path.join(fakeHome, '.local', 'state', 'dhpk', 'install-history.jsonl'),
  );
  assert.strictEqual(
    history.resolveHistoryFile({ HOME: fakeHome, XDG_STATE_HOME: xdgState }),
    path.join(xdgState, 'dhpk', 'install-history.jsonl'),
  );
  assert.strictEqual(
    history.resolveHistoryFile({ HOME: fakeHome, XDG_STATE_HOME: xdgState, DHPK_INSTALL_HISTORY_FILE: customFile }),
    customFile,
  );

  const disabled = history.appendInstallHistory(
    { surface: 'codex-sync', action: 'install', scope: 'project', exitCode: 0, verdict: 'INSTALL_PASS' },
    { env: { HOME: fakeHome, DHPK_INSTALL_HISTORY_FILE: customFile, DHPK_NO_INSTALL_HISTORY: '1' } },
  );
  assert.strictEqual(disabled.written, false);
  assert.strictEqual(disabled.skipped, true);
  assert.strictEqual(fs.existsSync(customFile), false);

  const secretToken = 'ghp_' + 'a'.repeat(24);
  const projectDir = path.join(fakeHome, 'projects', 'secret-app');
  const written = history.appendInstallHistory(
    {
      surface: 'codex-sync',
      action: 'install',
      scope: 'project',
      sourceVersion: `1.0.0-${secretToken}`,
      projectRoot: projectDir,
      exitCode: 0,
      verdict: 'INSTALL_PASS',
      reasonCodes: [`token=${secretToken}`, `/Users/alice_secret_user/secret-app`],
      beforeVersion: null,
      afterVersion: { version: '1.0.0', state: 'current' },
    },
    {
      env: {
        HOME: fakeHome,
        USER: 'alice_secret_user',
        DHPK_INSTALL_HISTORY_FILE: customFile,
        GITHUB_TOKEN: secretToken,
        COOKIE: 'session=topsecretcookie123',
      },
    },
  );
  assert.strictEqual(written.written, true);
  const records = readJsonl(customFile);
  assert.strictEqual(records.length, 1);
  assertDeidentifiedRecord(records[0], {
    rawPaths: [fakeHome, projectDir],
    secrets: [secretToken, 'topsecretcookie123'],
    usernames: ['alice_secret_user'],
  });
});

test('dhpk-install appends exactly one record per passing or blocked lifecycle run', () => {
  const root = makeTempDir('dhpk-hist-cli-');
  const project = path.join(root, 'my-project');
  const xdgState = path.join(root, 'state');
  const historyFile = path.join(xdgState, 'dhpk', 'install-history.jsonl');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });

  const env = { ...process.env, HOME: root, XDG_STATE_HOME: xdgState };
  for (const [surface, status] of [['codex-native', 0], ['cursor', 2]]) {
    const result = spawnSync(process.execPath, [DHPK_INSTALL, surface, 'plan', '--scope', 'project', '--project-root', project, '--json'], {
      cwd: ROOT, encoding: 'utf8', env, timeout: 90_000,
    });
    assert.strictEqual(result.status, status, result.stderr);
  }

  const records = readJsonl(historyFile);
  assert.strictEqual(records.length, 2, JSON.stringify(records));
  assert.strictEqual(records[0].surface, 'codex-native');
  assert.strictEqual(records[0].action, 'plan');
  assert.strictEqual(records[0].scope, 'project');
  assert.strictEqual(records[0].sourceVersion, PKG_VERSION);
  assert.strictEqual(records[0].exitCode, 0);
  assert.strictEqual(records[1].surface, 'cursor');
  assert.strictEqual(records[1].exitCode, 2);
  assert.strictEqual(records[1].verdict, 'BLOCKED');
  assert.ok(records[1].reasonCodes.includes('RETIRED_ROUTE'), JSON.stringify(records[1].reasonCodes));
  for (const record of records) assertDeidentifiedRecord(record, { rawPaths: [root, project] });
});

for (const [scenario, hasNode, relocated] of [
  ['checkout without Node', false, false],
  ['checkout with Node', true, false],
  ['relocated Skill without Node', false, true],
  ['relocated Skill without the shared module', true, true],
]) {
  test(`asset installer records install and plan outcomes in ${scenario}`, () => {
    const root = makeTempDir('dhpk-hist-assets-');
    const source = path.join(root, 'source');
    const target = path.join(root, 'project', '.claude', 'dhpk');
    const historyFile = path.join(root, 'assets-history.jsonl');
    fs.mkdirSync(path.join(source, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(source, 'scripts', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'dhpk', version: '1.2.3' }));
    fs.writeFileSync(path.join(source, 'hooks', 'hooks.json'), '{"hooks":{}}\n');
    fs.writeFileSync(path.join(source, 'scripts', 'hooks', 'guard.sh'), '#!/usr/bin/env bash\necho ok\n');

    let writer = ASSETS_SH;
    if (relocated) {
      writer = path.join(root, 'relocated skill', 'scripts', 'lib', 'install-assets-writer.sh');
      fs.mkdirSync(path.dirname(writer), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'lib', 'install-assets-writer.sh'), writer);
    }
    const bin = makeRestrictedBin(['bash', 'dirname', 'find', 'cmp', 'mkdir', 'cp', 'chmod', 'mktemp', 'rm', 'cat', 'python3', ...(hasNode ? ['node'] : [])]);
    const env = { ...process.env, PATH: bin, HOME: root, DHPK_INSTALL_HISTORY_FILE: historyFile };

    const okRes = spawnSync('bash', [writer, '--source', source, '--target', target, '--install', 'hooks'], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(okRes.status, 0, `${okRes.stdout}\n${okRes.stderr}`);

    // Introduce local edit to trigger conflict exit 3 on --plan --json
    fs.writeFileSync(path.join(target, 'hooks', 'hooks.json'), '{"hooks":{"edited":true}}\n');
    const conflictPlan = spawnSync('bash', [writer, '--source', source, '--target', target, '--install', 'hooks', '--plan', '--json'], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(conflictPlan.status, 3, `${conflictPlan.stdout}\n${conflictPlan.stderr}`);
    assert.strictEqual(JSON.parse(conflictPlan.stdout).verdict, 'CONFLICT');

    const records = readJsonl(historyFile);
    assert.strictEqual(records.length, 2);
    if (hasNode && !relocated) {
      assert.match(records[0].timestamp, /\.\d{3}Z$/, 'checkout uses the shared history writer');
    }
    assert.strictEqual(records[0].surface, 'claude-assets');
    assert.strictEqual(records[0].action, 'install');
    assert.strictEqual(records[0].sourceVersion, '1.2.3');
    assert.strictEqual(records[0].exitCode, 0);
    assert.strictEqual(records[0].verdict, 'INSTALL_PASS');
    assert.strictEqual(records[0].versions.before.version, null);
    assert.strictEqual(records[0].versions.after.version, '1.2.3');

    assert.strictEqual(records[1].surface, 'claude-assets');
    assert.strictEqual(records[1].action, 'plan');
    assert.strictEqual(records[1].exitCode, 3);
    assert.strictEqual(records[1].verdict, 'BLOCKED');
    assert.ok(records[1].reasonCodes.includes('CONFLICT'));
    assertDeidentifiedRecord(records[0], { rawPaths: [root, source, target] });
    assertDeidentifiedRecord(records[1], { rawPaths: [root, source, target] });
  });
}

test('install.sh logs dry-run and install attempts without altering exit codes', () => {
  const root = makeTempDir('dhpk-hist-install-sh-');
  const historyFile = path.join(root, 'install-sh-history.jsonl');
  const claudeBin = makeRestrictedBin(['bash', 'git', 'dirname', 'sed', 'cat', 'head', 'tail', 'tr', 'seq', 'awk', 'grep', 'cut', 'python3'], {
    claude: '#!/usr/bin/env bash\nif [[ "${1:-}" == plugin && "${2:-}" == install && "$*" == *"--help"* ]]; then echo "-s, --scope <scope> (default: \\"user\\")"; exit 0; fi\nif [[ "${1:-}" == plugin && "${2:-}" == list ]]; then echo "[]"; exit 0; fi\nexit 0\n',
  });
  const env = { ...process.env, PATH: claudeBin, HOME: root, DHPK_INSTALL_HISTORY_FILE: historyFile };

  const dryRes = spawnSync('bash', [INSTALL_SH, '--dry-run', '--non-interactive'], { encoding: 'utf8', env });
  assert.strictEqual(dryRes.status, 0, `${dryRes.stdout}\n${dryRes.stderr}`);

  const applyRes = spawnSync('bash', [INSTALL_SH, '--non-interactive', '--yes'], { encoding: 'utf8', env });
  assert.strictEqual(applyRes.status, 0, `${applyRes.stdout}\n${applyRes.stderr}`);

  const records = readJsonl(historyFile);
  assert.strictEqual(records.length, 2);
  assert.strictEqual(records[0].surface, 'claude');
  assert.strictEqual(records[0].action, 'plan');
  assert.strictEqual(records[0].exitCode, 0);
  assert.strictEqual(records[0].verdict, 'NOT_RUN');
  assert.strictEqual(records[1].surface, 'claude');
  assert.strictEqual(records[1].action, 'install');
  assert.strictEqual(records[1].exitCode, 0);
  assert.strictEqual(records[1].verdict, 'INSTALL_PASS');
});

test('read-only history path emits warning to stderr only and never fails or alters exit code', () => {
  const root = makeTempDir('dhpk-hist-ro-');
  const roDir = path.join(root, 'readonly');
  const badHistory = path.join(roDir, 'nested', 'history.jsonl');
  const project = path.join(root, 'project');
  fs.mkdirSync(roDir, { mode: 0o555, recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });

  const env = {
    ...process.env,
    HOME: root,
    DHPK_INSTALL_HISTORY_FILE: badHistory,
  };

  try {
    // 1. Passing dhpk-install run still exits 0 and emits valid JSON on stdout
    const okRes = spawnSync(process.execPath, [DHPK_INSTALL, 'codex-native', 'plan', '--scope', 'project', '--json'], {
      cwd: ROOT, encoding: 'utf8', env,
    });
    assert.strictEqual(okRes.status, 0, okRes.stderr);
    assert.strictEqual(JSON.parse(okRes.stdout).lifecycle.verdict, 'NOT_RUN');
    assert.match(okRes.stderr, /warning/i);

    // 2. Blocked --plan --json still exits 2 (not altered to 1 or 0)
    const blockedRes = spawnSync(process.execPath, [DHPK_INSTALL, 'cursor', 'plan', '--project-root', project, '--json'], {
      cwd: ROOT, encoding: 'utf8', env,
    });
    assert.strictEqual(blockedRes.status, 2, blockedRes.stderr);
    assert.strictEqual(JSON.parse(blockedRes.stdout).verdict, 'BLOCKED');
    assert.match(blockedRes.stderr, /warning/i);

    // 3. install-assets.sh still succeeds on read-only history path
    const assetsTarget = path.join(root, 'assets-proj', '.claude', 'dhpk');
    const assetsRes = spawnSync('bash', [ASSETS_SH, '--source', ROOT, '--target', assetsTarget, '--install', 'hooks'], {
      encoding: 'utf8', env,
    });
    assert.strictEqual(assetsRes.status, 0, `${assetsRes.stdout}\n${assetsRes.stderr}`);
    assert.match(assetsRes.stderr, /warning/i);

    // 4. install.sh still succeeds on read-only history path
    const claudeBin = makeRestrictedBin(['bash', 'git', 'dirname', 'sed', 'cat', 'head', 'tail', 'tr', 'seq', 'awk', 'grep', 'cut', 'python3'], {
      claude: '#!/usr/bin/env bash\nexit 0\n',
    });
    const installShRes = spawnSync('bash', [INSTALL_SH, '--dry-run', '--non-interactive'], {
      encoding: 'utf8', env: { ...env, PATH: claudeBin },
    });
    assert.strictEqual(installShRes.status, 0, `${installShRes.stdout}\n${installShRes.stderr}`);
    assert.match(installShRes.stderr, /warning/i);
  } finally {
    fs.chmodSync(roDir, 0o755);
  }
});

// A private copy of the CLI, so that a case can break one of its manifests.
let cliCopy = null;
function copiedCli() {
  if (cliCopy) return cliCopy;
  const root = makeTempDir('dhpk-hist-copy-');
  // The consumer probe of the CLI loads a script of the flow-guide Skill.
  for (const name of ['scripts', 'manifests', 'package.json', path.join('skills', 'flow-guide', 'scripts')]) {
    fs.cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
  }
  const manifest = (name) => path.join(root, 'manifests', name);
  const originals = new Map(['distribution-inventory.json', 'install-profiles.json']
    .map((name) => [name, fs.readFileSync(manifest(name), 'utf8')]));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  let runs = 0;
  cliCopy = {
    // `broken` maps a manifest to its new content; null removes the file.
    run(args, broken = {}) {
      for (const [name, content] of originals) fs.writeFileSync(manifest(name), content);
      for (const [name, content] of Object.entries(broken)) {
        if (content === null) fs.rmSync(manifest(name));
        else fs.writeFileSync(manifest(name), content);
      }
      runs += 1;
      const historyFile = path.join(root, `history-${runs}.jsonl`);
      const env = { ...process.env, HOME: root, DHPK_INSTALL_HISTORY_FILE: historyFile };
      delete env.DHPK_NO_INSTALL_HISTORY;
      const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'dhpk-install.js'), ...args], {
        cwd: project, encoding: 'utf8', env, timeout: 90_000,
      });
      return { ...result, records: readJsonl(historyFile) };
    },
  };
  return cliCopy;
}

for (const [scenario, content, errorText, reasonCode] of [
  ['unreadable', '{', /JSON/, 'UNEXPECTED_FAILURE'],
  ['missing', null, /ENOENT/, 'ENOENT'],
]) {
  test(`dhpk-install exits 2 on an ${scenario} inventory and does not record invalid arguments`, () => {
    const result = copiedCli().run(['status', '--all'], { 'distribution-inventory.json': content });

    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /^dhpk-install: /);
    assert.match(result.stderr, errorText);
    assert.strictEqual(result.records.length, 1, JSON.stringify(result.records));
    const [record] = result.records;
    assert.deepStrictEqual(
      [record.surface, record.action, record.scope, record.exitCode, record.verdict, record.reasonCodes],
      ['dhpk-install', 'load', null, 2, 'BLOCKED', [reasonCode]],
    );
  });
}

test('dhpk-install still exits 64 and records invalid-args for wrong arguments', () => {
  const result = copiedCli().run(['no-such-surface', 'plan']);

  assert.strictEqual(result.status, 64, result.stderr);
  assert.deepStrictEqual(result.records.map((record) => [record.action, record.exitCode]), [['invalid-args', 64]]);
});

for (const [scenario, args, label] of [
  ['verify without a surface', ['verify'], 'dhpk-install verify'],
  ['an update --all preview', ['update', '--all'], 'dhpk-install update'],
  ['a reset preview', ['update', '--all', '--reset'], 'dhpk-install update'],
]) {
  test(`dhpk-install writes no history record when ${scenario} throws`, () => {
    // The profiles are read after the arguments, and a parse error has no code.
    const result = copiedCli().run(args, { 'install-profiles.json': '{' });

    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, `BLOCKED: ${label} (UNEXPECTED_FAILURE)\n`);
    assert.deepStrictEqual(result.records, []);
  });
}

test('dhpk-install records a run that records on success when it throws', () => {
  const result = copiedCli().run(['codex-native', 'plan', '--scope', 'project'],{ 'install-profiles.json': '{' });

  assert.strictEqual(result.status, 2, result.stderr);
  assert.deepStrictEqual(
    result.records.map((record) => [record.surface, record.action, record.exitCode, record.reasonCodes]),
    [['codex-native', 'plan', 2, ['UNEXPECTED_FAILURE']]],
  );
});

test('testHistoryFile_EnvironmentOfATest_IsBelowTheTempRoot', () => {
  const file = require('../scripts/lib/install-history').resolveHistoryFile(process.env);
  assert.ok(file.startsWith(fs.realpathSync(os.tmpdir()) + path.sep), file);
});

run('install-history');
