'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');

const MACOS_INSTALLER_FILES = Object.freeze([
  { file: 'tests/physical-tmpdir.test.js' },
  { file: 'tests/macos-installer-darwin.test.js', env: { TMPDIR: '/private/tmp' } },
  { file: 'tests/install-codex-skills.test.js' },
  { file: 'tests/cli-dispatch-launcher.test.js' },
  { file: 'tests/run-bounded-node-test.test.js' },
  { file: 'tests/install-cursor-harness.test.js' },
  // 原 fixture 在大小寫不敏感檔案系統會碰撞，macOS 必須實際執行其指紋測試。
  { file: 'tests/content-fingerprint.test.js' },
  { file: 'tests/content-fingerprint-characterization.test.js' },
  { file: 'tests/content-fingerprint-tree-merkle.test.js' },
  { file: 'tests/receipt-primitives.test.js' },
]);

function runMacosInstallerSubset({
  execPath = process.execPath,
  cwd = ROOT,
  env = process.env,
  spawn = spawnSync,
} = {}) {
  for (const entry of MACOS_INSTALLER_FILES) {
    const result = spawn(execPath, [entry.file], {
      cwd,
      env: { ...env, ...(entry.env || {}) },
      stdio: 'inherit',
    });
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

function main(argv = process.argv.slice(2), deps = {}) {
  if (argv.length) {
    (deps.logError || console.error)(`macos-installer-files: unknown argument(s): ${argv.join(' ')}`);
    return 2;
  }
  return (deps.runSubset || runMacosInstallerSubset)();
}

if (require.main === module) {
  process.exitCode = main();
}

const LINUX_ONLY_INSTALLER_FILES = Object.freeze([
  'tests/install-assets.test.js',
  'tests/install-code-data-root.test.js',
  'tests/install-codex-adapter-journal.test.js',
  'tests/install-codex-fingerprint-algorithm.test.js',
  'tests/install-codex-inventory-context.test.js',
  'tests/install-codex-native-duplicate-remediation.test.js',
  'tests/install-codex-project-metadata.test.js',
  'tests/install-codex-runtime-assets.test.js',
  'tests/install-codex-skills-data-source.test.js',
  'tests/install-codex-skills-planning.test.js',
  'tests/install-codex-skills-reconciliation.test.js',
  'tests/install-codex-skills-uninstall.test.js',
  'tests/install-codex-sync-shared.test.js',
  'tests/install-consumer-gitignore.test.js',
  'tests/install-cursor-adapter-journal.test.js',
  'tests/install-cursor-plan.test.js',
  'tests/install-history.test.js',
  'tests/install-lock-bounded-wait.test.js',
  'tests/install-plan-json-boundaries.test.js',
  'tests/install-project-sync-source.test.js',
  'tests/install-prompts.test.js',
  'tests/install-ripgrep.test.js',
  'tests/install-shell-entry-parity.test.js',
  'tests/install-shell-entry-thin.test.js',
]);

module.exports = {
  MACOS_INSTALLER_FILES,
  LINUX_ONLY_INSTALLER_FILES,
  runMacosInstallerSubset,
  main,
};
