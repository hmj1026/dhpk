'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');

// --- load project config ---

// Coverage for scripts/hooks/_lib/load-project-config.sh: overlays project
// pluginConfigs.dhpk@dhpk.options.* onto CLAUDE_PLUGIN_OPTION_* env vars, with
// settings.local.json preferred over settings.json, plus the DHPK_HOOK_PROFILE
// one-shot override.

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'scripts', 'hooks', '_lib', 'load-project-config.sh');

function tmpRoot() {
  return makeTempDir('dhpk-lpc-');
}

function writeSettings(root, filename, options) {
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  const cfg = { pluginConfigs: { 'dhpk@dhpk': { options } } };
  fs.writeFileSync(path.join(root, '.claude', filename), JSON.stringify(cfg));
}

function sh(root, cmd, extraEnv) {
  const env = { ...process.env, ROOT: root, ...(extraEnv || {}) };
  delete env.DHPK_HOOK_PROFILE;
  delete env.DHPK_PROJECT_OPTION_HOOK_PROFILE;
  return spawnSync('bash', ['-c', `source "${LIB}"; ${cmd}`], { encoding: 'utf8', timeout: 10000, env });
}

test('exports CLAUDE_PLUGIN_OPTION_* from settings.local.json options', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.local.json', { hook_profile: 'minimal' });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_HOOK_PROFILE"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'minimal');
});

test('settings.local.json takes precedence over settings.json', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.json', { hook_profile: 'full' });
  writeSettings(root, 'settings.local.json', { hook_profile: 'minimal' });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_HOOK_PROFILE"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'minimal');
});

test('array option is joined with commas', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.local.json', { modules: ['php', 'laravel'] });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_MODULES"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'php,laravel');
});

test('credential path arrays round-trip without losing commas, quotes or spaces', () => {
  const root = tmpRoot();
  const paths = ['private folder/a,b', 'quote"file', "it's secret"];
  writeSettings(root, 'settings.local.json', { credential_read_paths: paths });
  const res = sh(root, 'printf "%s\\n%s" "$CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS" "$DHPK_PROJECT_OPTION_CREDENTIAL_READ_PATHS"',
    { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: '["global"]' });
  assert.strictEqual(res.status, 0, res.stderr);
  const [merged, project] = res.stdout.split('\n');
  assert.deepStrictEqual(JSON.parse(merged), paths);
  assert.deepStrictEqual(JSON.parse(project), paths);
});

test('credential path JSON string and global fallback retain their exact values', () => {
  const root = tmpRoot();
  const value = '[ "space path", "a,b", "a\\\"b" ]';
  writeSettings(root, 'settings.local.json', { credential_read_paths: value });
  const project = sh(root, 'printf "%s" "$CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS"',
    { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: '["global"]' });
  assert.strictEqual(project.stdout, value);
  const fallback = sh(tmpRoot(), 'printf "%s" "$CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS"',
    { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: '["global"]' });
  assert.strictEqual(fallback.stdout, '["global"]');
});

test('failed settings parser marks credential policy invalid without failing sourcing', () => {
  const root = tmpRoot();
  const bin = tmpRoot();
  writeSettings(root, 'settings.local.json', {});
  fs.symlinkSync('/bin/bash', path.join(bin, 'bash'));
  fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const res = sh(root, 'printf "%s" "${DHPK_CREDENTIAL_CONFIG_ERROR:-0}"', { PATH: bin });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, '1');
});

test('invalid credential policy values remain visible to the validator', () => {
  for (const value of [null, 42, { path: 'secret' }]) {
    const root = tmpRoot();
    writeSettings(root, 'settings.local.json', { credential_read_paths: value });
    const res = sh(root, 'printf "%s|%s" "${DHPK_CREDENTIAL_CONFIG_ERROR:-0}" "${CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS-unset}"',
      { CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS: '[]' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.startsWith('1|') || res.stdout.endsWith(`|${JSON.stringify(value)}`), res.stdout);
  }
});

test('malformed project settings and nonobject ancestry mark credential configuration invalid', () => {
  for (const contents of ['{broken', '[]', '{"pluginConfigs":null}', '{"pluginConfigs":{"dhpk@dhpk":null}}', '{"pluginConfigs":{"dhpk@dhpk":{"options":[]}}}']) {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), contents);
    const res = sh(root, 'printf "%s" "${DHPK_CREDENTIAL_CONFIG_ERROR:-0}"');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '1', contents);
  }
});

test('unreadable selected settings do not fall back to the less specific file', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.json', { credential_read_paths: ['fallback'] });
  fs.symlinkSync('missing.json', path.join(root, '.claude', 'settings.local.json'));
  const res = sh(root, 'printf "%s|%s" "${DHPK_CREDENTIAL_CONFIG_ERROR:-0}" "$CLAUDE_PLUGIN_OPTION_CREDENTIAL_READ_PATHS"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, '1|[]');
});

test('boolean option is converted to lowercase true/false string', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.local.json', { learning_db_enabled: true });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_LEARNING_DB_ENABLED"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'true');
});

test('no settings file preserves a global option without creating a project marker', () => {
  const root = tmpRoot();
  const res = sh(
    root,
    'echo "OUT:[${CLAUDE_PLUGIN_OPTION_HOOK_PROFILE:-unset}]"; echo "PROJECT:[${DHPK_PROJECT_OPTION_HOOK_PROFILE:-unset}]"',
    { CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'global-profile' },
  );
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('OUT:[global-profile]'), res.stdout);
  assert.ok(res.stdout.includes('PROJECT:[unset]'), res.stdout);
});

test('CLI-backed fast-worker model/effort keys pass through with standard layering', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.local.json', {
    codex_fast_worker_model: 'gpt-5.6-sol',
    codex_fast_worker_effort: 'high',
    agy_fast_worker_model: 'Gemini 3.6 Flash (High)',
  });
  const res = sh(
    root,
    'echo "M:$CLAUDE_PLUGIN_OPTION_CODEX_FAST_WORKER_MODEL"; ' +
      'echo "E:$CLAUDE_PLUGIN_OPTION_CODEX_FAST_WORKER_EFFORT"; ' +
      'echo "A:$CLAUDE_PLUGIN_OPTION_AGY_FAST_WORKER_MODEL"'
  );
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('M:gpt-5.6-sol'), res.stdout);
  assert.ok(res.stdout.includes('E:high'), res.stdout);
  // A value with spaces must round-trip intact (shlex.quote in the loader).
  assert.ok(res.stdout.includes('A:Gemini 3.6 Flash (High)'), res.stdout);
});

test('project settings.local.json overrides global settings.json for a CLI-worker key', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.json', { codex_fast_worker_model: 'gpt-5.6-luna' });
  writeSettings(root, 'settings.local.json', { codex_fast_worker_model: 'gpt-5.6-sol' });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_CODEX_FAST_WORKER_MODEL"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'gpt-5.6-sol');
});

test('cross_provider keeps the project-scope marker for precedence resolution', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.json', { cross_provider: false });
  writeSettings(root, 'settings.local.json', { cross_provider: true });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_CROSS_PROVIDER|$DHPK_PROJECT_OPTION_CROSS_PROVIDER"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'true|true');
});

test('DHPK_HOOK_PROFILE env one-shot override wins over settings file', () => {
  const root = tmpRoot();
  writeSettings(root, 'settings.local.json', { hook_profile: 'full' });
  const env = { ...process.env, ROOT: root, DHPK_HOOK_PROFILE: 'minimal' };
  const res = spawnSync('bash', ['-c', `source "${LIB}"; echo "$CLAUDE_PLUGIN_OPTION_HOOK_PROFILE"`], {
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'minimal');
});

{
  // F45 source block: runtime-config.test.js
  'use strict';

  // Contract tests for the normalized runtime configuration seam. The loader
  // still exports CLAUDE_PLUGIN_OPTION_* for compatibility; these helpers define
  // the precedence and value normalization consumed by hooks.

  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');
  const LOADER = path.join(ROOT, 'scripts', 'hooks', '_lib', 'load-project-config.sh');
  const RUNTIME = path.join(ROOT, 'scripts', 'hooks', '_lib', 'runtime-config.sh');

  function tmpRoot() {
    return makeTempDir('dhpk-runtime-config-');
  }

  function settings(root, options) {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options } },
    }));
  }

  function sh(root, command, extraEnv = {}) {
    const env = { ...process.env, ROOT: root, ...extraEnv };
    return spawnSync('/bin/bash', ['-c', `source "${LOADER}"; source "${RUNTIME}"; ${command}`], {
      env,
      encoding: 'utf8',
      timeout: 10000,
    });
  }

  test('config_get applies project-loaded values while preserving a default', () => {
    const root = tmpRoot();
    settings(root, { hook_profile: 'strict' });
    const res = sh(root, 'printf "%s|%s" "$(dhpk_config_get hook_profile standard)" "$(dhpk_config_get missing fallback)"');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, 'strict|fallback');
  });

  test('config_profile gives one normalized value and honors the one-shot override', () => {
    const root = tmpRoot();
    settings(root, { hook_profile: 'strict' });
    const res = sh(root, 'dhpk_config_profile', { DHPK_HOOK_PROFILE: 'minimal' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), 'minimal');
  });

  test('config_bool accepts common spellings and falls back for invalid input', () => {
    const root = tmpRoot();
    const res = sh(root, [
      'printf "%s|" "$(dhpk_config_bool feature true)"',
      'export CLAUDE_PLUGIN_OPTION_FEATURE=off; printf "%s|" "$(dhpk_config_bool feature true)"',
      'export CLAUDE_PLUGIN_OPTION_FEATURE=maybe; printf "%s" "$(dhpk_config_bool feature false)"',
    ].join('; '));
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, 'true|false|false');
  });

  test('config_csv trims blanks and emits a stable comma-separated value', () => {
    const root = tmpRoot();
    settings(root, { modules: [' php ', 'laravel', ''] });
    const res = sh(root, 'dhpk_config_csv modules fallback');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), 'php,laravel');
  });

  test('runtime config falls back safely when project settings exist but Python is unavailable', () => {
    const root = tmpRoot();
    const noPythonBin = tmpRoot();
    settings(root, { hook_profile: 'strict', modules: ['php'] });
    fs.symlinkSync(fs.realpathSync('/usr/bin/tr'), path.join(noPythonBin, 'tr'));
    fs.symlinkSync(fs.realpathSync('/usr/bin/awk'), path.join(noPythonBin, 'awk'));
    try {
      assert.ok(!fs.existsSync(path.join(noPythonBin, 'python3')));
      const res = sh(root,
        'dhpk_config_profile; printf "\\n"; dhpk_config_bool absent false; printf "\\n"; dhpk_config_csv absent fallback; printf "\\n"',
        { PATH: noPythonBin });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.deepStrictEqual(res.stdout.trim().split('\n'), ['standard', 'false', 'fallback']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(noPythonBin, { recursive: true, force: true });
    }
  });

}

{
  // F45 source block: session-env.test.js
  'use strict';

  // Coverage for scripts/hooks/_lib/session-env.sh: the canonical project-root /
  // sessions-dir / payload-read resolution every hook sources, replacing three
  // divergent inline fallback chains.

  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');
  const LIB = path.join(ROOT, 'scripts', 'hooks', '_lib', 'session-env.sh');

  function tmpDir(prefix) {
    return fs.realpathSync(makeTempDir(prefix));
  }

  function sh(cmd, { cwd, projectDir, input, sourceLib = true, extraEnv = {} } = {}) {
    const env = { ...process.env, ...extraEnv };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    if (projectDir === undefined) delete env.CLAUDE_PROJECT_DIR;
    else env.CLAUDE_PROJECT_DIR = projectDir;
    const source = sourceLib ? `source "${LIB}"; ` : '';
    return spawnSync('/bin/bash', ['-c', `set -euo pipefail; ${source}${cmd}`], {
      encoding: 'utf8',
      timeout: 10000,
      cwd: cwd || ROOT,
      env,
      input: input === undefined ? '' : input,
    });
  }

  test('dhpk_root prefers CLAUDE_PROJECT_DIR over git toplevel', () => {
    const project = tmpDir('dhpk-senv-proj-');
    // cwd is this repo (a git toplevel) — env must still win.
    const res = sh('dhpk_root', { projectDir: project });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, project);
  });

  test('dhpk_root falls back to git toplevel from a repo subdirectory', () => {
    const repo = tmpDir('dhpk-senv-repo-');
    spawnSync('git', ['init', '-q'], { cwd: repo });
    const sub = path.join(repo, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    const res = sh('dhpk_root', { cwd: sub });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, repo);
  });

  test('dhpk_root falls back to pwd outside any repo', () => {
    const dir = tmpDir('dhpk-senv-norepo-');
    const res = sh('dhpk_root', { cwd: dir });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, dir);
  });

  test('dhpk_sessions_dir appends the sessions path to an explicit root', () => {
    const res = sh('dhpk_sessions_dir /some/root', {});
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '/some/root/.claude/artifacts/sessions');
  });

  test('dhpk_sessions_dir resolves the root itself when no arg is given', () => {
    const project = tmpDir('dhpk-senv-sess-');
    const res = sh('dhpk_sessions_dir', { projectDir: project });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, path.join(project, '.claude', 'artifacts', 'sessions'));
  });

  test('dhpk_read_payload echoes stdin and never fails', () => {
    const res = sh('PAYLOAD="$(dhpk_read_payload)"; printf "%s" "$PAYLOAD"', {
      input: '{"tool_input":{"file_path":"a.php"}}',
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, '{"tool_input":{"file_path":"a.php"}}');
  });

  test('sidecar basename registry constants are defined', () => {
    const res = sh(
      'printf "%s\\n%s" "$DHPK_SIDECAR_MODULE_FINDINGS" "$DHPK_SIDECAR_SUBAGENT_LOG"',
      {}
    );
    assert.strictEqual(res.status, 0, res.stderr);
    assert.deepStrictEqual(res.stdout.split('\n'), [
      '.module-findings',
      'subagent-dispatch.jsonl',
    ]);
  });

  test('sourcing twice leaves exported environment and project files unchanged', () => {
    const scratch = tmpDir('dhpk-senv-source-');
    try {
      const res = sh([
        'before_env="$(export -p)"',
        'before_files="$(find . -mindepth 1 -print | LC_ALL=C sort)"',
        'before_pwd="$PWD"',
        `source "${LIB}"`,
        `source "${LIB}"`,
        'after_env="$(export -p)"',
        'after_files="$(find . -mindepth 1 -print | LC_ALL=C sort)"',
        'test "$before_env" = "$after_env"',
        'test "$before_files" = "$after_files"',
        'test "$before_pwd" = "$PWD"',
        'test "$DHPK_SIDECAR_MODULE_FINDINGS" = ".module-findings"',
        'test "$DHPK_SIDECAR_SUBAGENT_LOG" = "subagent-dispatch.jsonl"',
        'printf ok',
      ].join('; '), { cwd: scratch, projectDir: scratch, sourceLib: false });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.strictEqual(res.stdout, 'ok');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

function writeStacksSettings(root, coreOptions, stacksOptions) {
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  const configs = {};
  if (coreOptions) configs['dhpk@dhpk'] = { options: coreOptions };
  if (stacksOptions) configs['dhpk-stacks@dhpk'] = { options: stacksOptions };
  fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({ pluginConfigs: configs }));
}

test('modules from the dhpk-stacks project options reach the hooks', () => {
  const root = tmpRoot();
  writeStacksSettings(root, { hook_profile: 'minimal' }, { modules: ['js', 'python'] });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_MODULES|$CLAUDE_PLUGIN_OPTION_HOOK_PROFILE"');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), 'js,python|minimal');
});

test('a legacy modules value under dhpk@dhpk is still read', () => {
  const root = tmpRoot();
  writeStacksSettings(root, { modules: 'php-7.4' }, null);
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_MODULES"');
  assert.strictEqual(res.stdout.trim(), 'php-7.4');
});

test('dhpk-stacks project options win over the legacy dhpk@dhpk value', () => {
  const root = tmpRoot();
  writeStacksSettings(root, { modules: 'php-7.4' }, { modules: 'js' });
  const res = sh(root, 'echo "$CLAUDE_PLUGIN_OPTION_MODULES"');
  assert.strictEqual(res.stdout.trim(), 'js');
});

test('a malformed dhpk-stacks entry marks the configuration invalid like a malformed core entry', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({ pluginConfigs: { 'dhpk-stacks@dhpk': null } }));
  const res = sh(root, 'echo "${DHPK_CREDENTIAL_CONFIG_ERROR:-}"');
  assert.strictEqual(res.stdout.trim(), '1');
});

// --- plugin root ---

// ADR 0038 (#1446): hook scripts resolve their package root from the PHYSICAL
// executing script through _lib/plugin-root.sh. CLAUDE_PLUGIN_ROOT is
// process-wide and never selects the root, even when it holds dhpk files.

const PLUGIN_ROOT_ROOT = fs.realpathSync(path.join(__dirname, '..'));
const HOOKS = path.join(PLUGIN_ROOT_ROOT, 'scripts', 'hooks');
const PLUGIN_ROOT_LIB = path.join(HOOKS, '_lib', 'plugin-root.sh');

const HOOK_FILES = [
  'pre-bash-dispatch.sh',
  'session-start.sh',
  'session-end.sh',
  'userpromptsubmit-skill-hint.sh',
  'stop-advisory-dispatch.sh',
];

function withTmp(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk plugin-root ')));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Minimal package: <pkg>/scripts/hooks/{probe.sh,_lib/{plugin-root.sh,session-env.sh}}.
function makePackage(base, name, { withAsset = true } = {}) {
  const pkg = path.join(base, name);
  const hooks = path.join(pkg, 'scripts', 'hooks');
  fs.mkdirSync(path.join(hooks, '_lib'), { recursive: true });
  fs.copyFileSync(PLUGIN_ROOT_LIB, path.join(hooks, '_lib', 'plugin-root.sh'));
  if (withAsset) fs.writeFileSync(path.join(hooks, '_lib', 'session-env.sh'), '');
  fs.writeFileSync(
    path.join(hooks, 'probe.sh'),
    [
      '#!/usr/bin/env bash',
      '_dhpk_self="$0"',
      'while [ -L "$_dhpk_self" ]; do',
      '    _dhpk_link="$(readlink "$_dhpk_self")"',
      '    case "$_dhpk_link" in /*) _dhpk_self="$_dhpk_link" ;; *) _dhpk_self="$(dirname "$_dhpk_self")/$_dhpk_link" ;; esac',
      'done',
      '_dhpk_hooks_dir="$(cd -P "$(dirname "$_dhpk_self")" && pwd)"',
      '. "$_dhpk_hooks_dir/_lib/plugin-root.sh"',
      'dhpk_plugin_root "$_dhpk_hooks_dir" || exit 1',
      'printf \'%s\\n\' "$PLUGIN_ROOT"',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  return pkg;
}

function probe(script, envRoot, args = [], extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.CLAUDE_PLUGIN_ROOT;
  if (envRoot !== undefined) env.CLAUDE_PLUGIN_ROOT = envRoot;
  return spawnSync('bash', [script, ...args], { encoding: 'utf8', env });
}

function foreignPlugin(base) {
  const foreign = path.join(base, 'foreign plugin');
  fs.mkdirSync(path.join(foreign, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(foreign, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'foreign-fixture', version: '999.0.0' })
  );
  return foreign;
}

test('unset CLAUDE_PLUGIN_ROOT resolves to the owning package', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg one');
    const res = probe(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), undefined);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('empty CLAUDE_PLUGIN_ROOT resolves to the owning package', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg');
    const res = probe(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), '');
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('nonexistent CLAUDE_PLUGIN_ROOT is ignored', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg');
    const res = probe(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), path.join(base, 'does-not-exist'));
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('foreign plugin in CLAUDE_PLUGIN_ROOT is ignored', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg');
    const res = probe(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), foreignPlugin(base));
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('another full dhpk copy in CLAUDE_PLUGIN_ROOT is NOT chosen', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg a');
    const copy = makePackage(base, 'pkg b');
    const res = probe(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), copy);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('symlink invoked from another directory resolves to the physical package', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg real');
    const elsewhere = path.join(base, 'other dir');
    fs.mkdirSync(elsewhere);
    const link = path.join(elsewhere, 'link-probe.sh');
    fs.symlinkSync(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), link);
    const res = spawnSync('bash', [link], {
      cwd: elsewhere,
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: makePackage(base, 'decoy') },
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('relative symlink chain resolves to the physical package', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'pkg real');
    const elsewhere = path.join(base, 'other dir');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(path.join('..', 'pkg real', 'scripts', 'hooks', 'probe.sh'), path.join(elsewhere, 'hop1.sh'));
    fs.symlinkSync('hop1.sh', path.join(elsewhere, 'hop2.sh'));
    const res = spawnSync('bash', ['hop2.sh'], {
      cwd: elsewhere,
      encoding: 'utf8',
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout.trim(), pkg);
  });
});

test('missing required asset fails with stderr and never searches elsewhere', () => {
  withTmp((base) => {
    const pkg = makePackage(base, 'broken pkg', { withAsset: false });
    const copy = makePackage(base, 'complete copy');
    const res = probe(path.join(pkg, 'scripts', 'hooks', 'probe.sh'), copy);
    assert.notStrictEqual(res.status, 0);
    assert.strictEqual(res.stdout.trim(), '');
    assert.ok(/no dhpk package root/.test(res.stderr), res.stderr);
  });
});

test('unresolvable hooks directory fails with one stderr line', () => {
  for (const dir of ['/nonexistent/dhpk/scripts/hooks', 'hooks', 'a/hooks']) {
    const res = spawnSync('bash', ['-c', '. "$1"; dhpk_plugin_root "$2"', '_', PLUGIN_ROOT_LIB, dir], { encoding: 'utf8' });
    assert.notStrictEqual(res.status, 0, dir);
    assert.strictEqual(res.stdout.trim(), '');
    assert.strictEqual(res.stderr.trim().split('\n').length, 1, res.stderr);
  }
});

test('empty hooks directory argument fails with stderr', () => {
  const res = spawnSync('bash', ['-c', '. "$1"; dhpk_plugin_root ""', '_', PLUGIN_ROOT_LIB], { encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0);
  assert.ok(res.stderr.length > 0);
});

test('helper cites ADR 0038 and never reads CLAUDE_PLUGIN_ROOT', () => {
  const text = fs.readFileSync(PLUGIN_ROOT_LIB, 'utf8');
  assert.ok(text.includes('0038'));
  const code = text.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.ok(!code.includes('CLAUDE_PLUGIN_ROOT'));
});

test('every hook that resolves PLUGIN_ROOT uses the shared resolver', () => {
  for (const name of HOOK_FILES) {
    const text = fs.readFileSync(path.join(HOOKS, name), 'utf8');
    assert.ok(text.includes('_lib/plugin-root.sh'), `${name} must source _lib/plugin-root.sh`);
    assert.ok(!text.includes('${CLAUDE_PLUGIN_ROOT:-$(cd'), `${name} still trusts CLAUDE_PLUGIN_ROOT blindly`);
    assert.ok(text.includes('dhpk_plugin_root "$_dhpk_hooks_dir"'), `${name} must pass the physical hooks directory`);
  }
});

test('session-start runs when CLAUDE_PLUGIN_ROOT names another plugin', () => {
  withTmp((other) => {
    const env = { ...process.env, LC_ALL: 'C', LANG: 'C', CLAUDE_PLUGIN_ROOT: foreignPlugin(other), CLAUDE_PROJECT_DIR: other };
    const res = spawnSync('bash', [path.join(HOOKS, 'session-start.sh')], {
      cwd: other,
      encoding: 'utf8',
      input: '{}',
      env,
    });
    assert.ok(!/No such file/.test(res.stderr), res.stderr);
    assert.strictEqual(res.status, 0, res.stderr);
  });
});

test('session-start invoked through a symlink still finds its package', () => {
  withTmp((base) => {
    const link = path.join(base, 'session-start-link.sh');
    fs.symlinkSync(path.join(HOOKS, 'session-start.sh'), link);
    const env = { ...process.env, LC_ALL: 'C', LANG: 'C', CLAUDE_PLUGIN_ROOT: foreignPlugin(base), CLAUDE_PROJECT_DIR: base };
    const res = spawnSync('bash', [link], { cwd: base, encoding: 'utf8', input: '{}', env });
    assert.ok(!/No such file/.test(res.stderr), res.stderr);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('[dhpk dispatch]'), res.stdout);
  });
});

run('hook-project-config');
