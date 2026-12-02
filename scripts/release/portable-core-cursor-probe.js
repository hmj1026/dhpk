#!/usr/bin/env node
'use strict';

// Prepares the manual Cursor probe for the Portable Core package
// (OpenSpec change portable-core-package-layout, tasks 1.2, 1.3 and 1.5).
// Cursor discovery cannot run headless, so this script only stages a
// disposable fixture under --out and prints the steps; a maintainer runs
// them in Cursor and records the results. It never writes inside the
// checkout or the user's Cursor configuration.

const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_NAME = 'dhpk-portable-probe';
const DUPLICATE_AGENT = 'code-reviewer';

function parseArgs(argv) {
  const index = argv.indexOf('--out');
  if (index === -1 || !argv[index + 1]) {
    throw new Error('usage: portable-core-cursor-probe.js --out <empty-scratch-dir> [--package <dist/plugin>]');
  }
  const pkgIndex = argv.indexOf('--package');
  return {
    out: path.resolve(argv[index + 1]),
    pkg: path.resolve(pkgIndex === -1 ? path.join(__dirname, '..', '..', 'dist', 'plugin') : argv[pkgIndex + 1]),
  };
}

function assertOutsideCheckout(out) {
  const checkout = path.resolve(__dirname, '..', '..');
  const rel = path.relative(checkout, out);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new Error(`--out must be outside the checkout: ${out}`);
  }
}

function stageFixture({ out, pkg }) {
  if (!fs.existsSync(path.join(pkg, '.cursor-plugin', 'plugin.json'))) {
    throw new Error(`no .cursor-plugin/plugin.json under ${pkg}; run npm run build first`);
  }
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) {
    throw new Error(`--out must be empty: ${out}`);
  }
  const pluginCopy = path.join(out, PLUGIN_NAME);
  const project = path.join(out, 'project');
  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(pkg, pluginCopy, { recursive: true, verbatimSymlinks: true });
  const agentsDir = path.join(project, '.claude', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, `${DUPLICATE_AGENT}.md`),
    `---\nname: ${DUPLICATE_AGENT}\ndescription: PROJECT-COPY duplicate probe agent\n---\n\nProject copy used only to detect duplicate discovery.\n`,
  );
  return { pluginCopy, project };
}

function steps({ pluginCopy, project }) {
  const target = `~/.cursor/plugins/local/${PLUGIN_NAME}`;
  return [
    `Fixture staged. Plugin copy: ${pluginCopy}`,
    `Throwaway project: ${project}`,
    '',
    'In Cursor (record Help > About version):',
    `1. Copy (do not symlink) the plugin copy to ${target}.`,
    `2. Open the throwaway project folder, then run "Developer: Reload Window".`,
    '3. Open Customize. Record for the plugin:',
    '   1.2 manifest: the plugin is listed and its skills come from skills/ (PASS if listed).',
    '   1.3 agents: Cursor lists agents from com.cursor/agents (e.g. code-reviewer, architect).',
    `   1.3 duplicates: does "${DUPLICATE_AGENT}" appear twice (plugin + project .claude/agents)?`,
    '   1.5 isolation: no hooks are listed; no Claude-form agent text (com.anthropic.claude-code) or',
    '       AGY-form root agents/ appear; rules come from com.cursor/rules (.mdc).',
    `4. Remove ${target} and reload.`,
    '',
    'Report each row as: probe | Cursor version | PASS/FAIL/BLOCKED | observed result.',
  ].join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  assertOutsideCheckout(args.out);
  process.stdout.write(`${steps(stageFixture(args))}\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = { stageFixture, steps, PLUGIN_NAME, DUPLICATE_AGENT };
