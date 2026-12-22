#!/usr/bin/env node
'use strict';

// Zero-dependency JavaScript guardrail. Every tracked or new .js/.cjs file
// must parse as CommonJS; tests must not embed the current package version
// except for a same-line `dhpk:historical-version-fixture` annotation.
// Modules with a line-start `// dhpk:read-only-planner` comment observe
// untrusted on-disk state: they read through descriptors opened with O_NOFOLLOW
// and validated with fstatSync, never write/spawn/call readFileSync, and must
// not return raw error.message in summary/detail fields. Semantic invariants:
// return BLOCKED with stable uppercase code (never throw), keep non-READY
// actions preserve-only, and bound per-call work with named constants.
// Top-level tests/*.test.js files must require ./_lib/tinytest and call run('<suite>')
// as statements (comments do not count) so run-all finds the summary line.
// Modules with a line-start `// dhpk:json-cli` comment must set process.exitCode
// instead of calling process.exit() so piped JSON stdout drains cleanly. The
// marker covers internal JSON CLIs; public consumer entrypoints stay in the
// explicit registry of scripts/ci/validate-json-cli-termination.js.
//
//   node scripts/ci/validate-js-guardrails.js

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PLANNER_MARKER = 'dhpk:read-only-planner';
const PLANNER_MARKER_LINE = new RegExp(`^// ${PLANNER_MARKER}\\b`, 'm');
const JSON_CLI_MARKER = 'dhpk:json-cli';
const JSON_CLI_MARKER_LINE = new RegExp(`^// ${JSON_CLI_MARKER}\\b`, 'm');
const HISTORICAL_VERSION_FIXTURE_MARKER = 'dhpk:historical-version-fixture';
const RUNTIME_GUIDANCE_MARKER_LINE = /^\/\/ dhpk:runtime-guidance-test\b/m;
const TOP_LEVEL_TEST_FILE = /^tests\/[^/]+\.test\.js$/;
const BLOCK_COMMENT = /^[ \t]*\/\*[\s\S]*?\*\//gm;
const TINYTEST_REQUIRE_STATEMENT = /^[ \t]*(?:const|let|var)\b([^=;]*)=\s*require\(\s*['"]\.\/_lib\/tinytest(?:\.js)?['"]\s*\)/m;
const LINE_COMMENT = /^[ \t]*\/\/.*$/gm;
const RELATIVE_REQUIRE = /\brequire\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/;
const RUN_BINDING = /\brun\b(?:\s*:\s*(\w+))?/;
const CONTENT_READER = /\b(?:readFileSync|readFile|createReadStream)\b/;
const GH_MODULE = 'scripts/lib/gh.js';
const DIRECT_GH_SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"`]gh['"`]\s*(?:,|\))/;
const RUNNER_GH_CALL = /(?:^|[^\w$.])(?!if\b|for\b|while\b|switch\b|catch\b|return\b|throw\b|typeof\b|void\b|delete\b|new\b)[A-Za-z_$][\w$]*\s*\(\s*['"`]gh['"`]\s*,/;
const DOTTED_RUNNER_GH_CALL = /\.\s*(?:run|runner|exec|spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"`]gh['"`]\s*,/;
const PROJECT_SYNC_COMMAND_MODULE = 'scripts/lib/project-sync-command.js';
const HAND_WRITTEN_PROJECT_SYNC_COMMAND = /\bdhpk-install\s+(?:codex-sync|cursor|\$\{[^}\r\n]+\})\s+(?:install\b|update\b(?!\s+--reset\b)|\$\{[^}\r\n]+\})/;
const STRING_OR_TEMPLATE = /(['"])(?:\\[\s\S]|(?!\1)[^\\])*\1|`(?:\\[\s\S]|[^`\\])*`/g;
const HAND_WRITTEN_HOOK_COMMAND = /(?:install-(?:codex-skills|cursor-harness)\.sh|\$\{INSTALLER_SCRIPT\})[\s\S]*?(?:--migrate\b|--update\b(?![ \t]+(?:--adopt\b|--plan\b|\$\{collision\.action\})))/;

const WRITE_APIS = [
  'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdtempSync',
  'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'cpSync', 'symlinkSync',
  'linkSync', 'chmodSync', 'chownSync', 'truncateSync', 'utimesSync', 'createWriteStream',
  'writeSync', 'writevSync',
];

const PLANNER_RULES = [
  { pattern: /\breadFileSync\b/, message: 'read-only planner uses readFileSync; read through a descriptor opened with O_NOFOLLOW' },
  { pattern: new RegExp(`\\b(${WRITE_APIS.join('|')})\\b|\\.promises\\b|['"](node:)?fs/promises['"]`), message: 'read-only planner uses write API' },
  { pattern: /\bO_(WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/, message: 'read-only planner opens a file for writing' },
  { pattern: /\bopenSync\s*\([^,)]*,\s*['"](?!r['"])[^'"]*['"]/, message: 'read-only planner opens a file for writing' },
  { pattern: /['"](node:)?child_process['"]/, message: 'read-only planner spawns processes' },
  { pattern: /\b(?:summary|detail)\s*:[^\n;]*\b(?:err|error)\.message\b/, message: 'read-only planner exposes raw error.message in summary/detail; return a sanitized message' },
];

function plannerOpenContractErrors(relativePath, source) {
  if (!/\bopenSync\b/.test(source)) return [];
  const errors = [];
  if (!/\bO_NOFOLLOW\b/.test(source)) {
    errors.push(`${relativePath}: read-only planner uses openSync without O_NOFOLLOW`);
  }
  if (!/\bfstatSync\b/.test(source)) {
    errors.push(`${relativePath}: read-only planner uses openSync without fstatSync descriptor validation`);
  }
  return errors;
}

function listFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.js', '*.cjs'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(output.split('\0').filter(Boolean))].sort();
}

function syntaxError(relativePath, source) {
  const body = source.startsWith('#!') ? `//${source.slice(2)}` : source;
  try {
    new vm.Script(`(function (exports, require, module, __filename, __dirname) {${body}\n})`, { filename: relativePath });
    return null;
  } catch (error) {
    return `${relativePath}: syntax: ${error.message}`;
  }
}

function plannerErrors(relativePath, source) {
  return [
    ...PLANNER_RULES
      .filter((rule) => rule.pattern.test(source))
      .map((rule) => `${relativePath}: ${rule.message}`),
    ...plannerOpenContractErrors(relativePath, source),
  ];
}

function currentVersionLiteralErrors(relativePath, source, version) {
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literalPattern = new RegExp("(['\"`])" + escapedVersion + '\\1', 'g');
  return source.split(/\r?\n/).flatMap((line, index) => {
    const literals = [...line.matchAll(literalPattern)];
    if (literals.length === 0) return [];

    const marker = line.indexOf(`// ${HISTORICAL_VERSION_FIXTURE_MARKER}`);
    const markedLine = literals.length === 1 && marker >= 0 && literals.every((literal) => (
      marker >= literal.index + literal[0].length
    ));
    if (markedLine) return [];

    return [
      `${relativePath}: line ${index + 1}: test contains current package version "${version}"; read package.json or mark an intentional fixture with // ${HISTORICAL_VERSION_FIXTURE_MARKER}`,
    ];
  });
}

function callsTinytestRun(code) {
  const required = TINYTEST_REQUIRE_STATEMENT.exec(code);
  if (!required) return false;
  const binding = RUN_BINDING.exec(required[1]);
  if (!binding) return false;
  const runName = binding[1] || 'run';
  return new RegExp(`^[ \\t]*(?:await\\s+)?${runName}\\(\\s*['"\`]`, 'm').test(code);
}

function tinytestHarnessErrors(relativePath, source) {
  const code = source.replace(BLOCK_COMMENT, '');
  if (callsTinytestRun(code)) return [];
  return [
    `${relativePath}: top-level test must use the tinytest harness so run-all sees its summary line; add require('./_lib/tinytest') and a closing run('<suite-name>') call, then check with node tests/run-all.js ${relativePath}`,
  ];
}

function tinytestRequireOrderErrors(relativePath, source) {
  const code = source.replace(BLOCK_COMMENT, '');
  const harness = TINYTEST_REQUIRE_STATEMENT.exec(code);
  if (!harness) return [];
  const above = code.slice(0, harness.index).replace(LINE_COMMENT, '');
  const offending = RELATIVE_REQUIRE.exec(above);
  if (!offending) return [];
  return [
    `${relativePath}: require('${offending[1]}') loads before the tinytest harness; move the require('./_lib/tinytest') above it because the harness sets the temp root of a direct run`,
  ];
}

function directGhErrors(relativePath, source) {
  if (!relativePath.startsWith('scripts/') || relativePath === GH_MODULE) return [];
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  if (DIRECT_GH_SPAWN.test(code) || RUNNER_GH_CALL.test(code) || DOTTED_RUNNER_GH_CALL.test(code)) {
    return [`${relativePath}: starts gh directly; use ${GH_MODULE}`];
  }
  return [];
}

function normalizeProjectSyncSource(code) {
  let text = code;
  for (let i = 0; i < 4; i += 1) {
    const next = text
      .replace(/(['"])\s*\+\s*\1/g, '')
      .replace(/(['"])\s*\+\s*([^'"`;{}\r\n]+?)\s*\+\s*\1/g, (_, _q, expr) => `\${${expr.trim()}}`);
    if (next === text) break;
    text = next;
  }
  return text.replace(/(['"])\s*\+\s*([A-Za-z_$][\w$.]*)/g, (_, quote, expr) => `\${${expr}}${quote}`);
}

function projectSyncCommandErrors(relativePath, source) {
  if (!relativePath.startsWith('scripts/') || relativePath === PROJECT_SYNC_COMMAND_MODULE) return [];
  const code = normalizeProjectSyncSource(source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, ''));
  const literals = code.match(STRING_OR_TEMPLATE) || [];
  if (HAND_WRITTEN_PROJECT_SYNC_COMMAND.test(code) || literals.some((text) => HAND_WRITTEN_HOOK_COMMAND.test(text))) {
    return [`${relativePath}: builds a dhpk-install project-sync command directly; use projectSyncCommand from ${PROJECT_SYNC_COMMAND_MODULE}`];
  }
  return [];
}

function checkFiles(root, files, stats = { plannerFiles: [] }) {
  const errors = [];
  const testFiles = new Set(files.filter((relativePath) => (
    relativePath.startsWith('tests/') && /\.(?:js|cjs)$/.test(relativePath)
  )));
  let packageVersion = null;
  if (testFiles.size > 0) {
    try {
      const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (typeof packageJson.version === 'string' && packageJson.version.trim() !== '') {
        packageVersion = packageJson.version;
      } else {
        errors.push('package.json: version must be a non-empty string for the test version guardrail');
      }
    } catch (error) {
      errors.push(`package.json: unable to read version for the test version guardrail: ${error.message}`);
    }
  }

  for (const relativePath of files) {
    const absolute = path.join(root, relativePath);
    if (!fs.existsSync(absolute)) continue;
    const source = fs.readFileSync(absolute, 'utf8');
    const syntax = syntaxError(relativePath, source);
    if (syntax) {
      errors.push(syntax);
      continue;
    }
    if (packageVersion !== null && testFiles.has(relativePath)) {
      errors.push(...currentVersionLiteralErrors(relativePath, source, packageVersion));
    }
    if (TOP_LEVEL_TEST_FILE.test(relativePath)) {
      errors.push(...tinytestHarnessErrors(relativePath, source));
      errors.push(...tinytestRequireOrderErrors(relativePath, source));
    }
    if (testFiles.has(relativePath) && RUNTIME_GUIDANCE_MARKER_LINE.test(source) && CONTENT_READER.test(source)) {
      errors.push(`${relativePath}: runtime-guidance test uses a raw content reader; exercise runtime behavior, shared metadata parsers, or resource existence instead`);
    }
    if (JSON_CLI_MARKER_LINE.test(source) && /\bprocess\.exit\s*\(/.test(source)) {
      errors.push(`${relativePath}: json-cli module calls process.exit(); set process.exitCode so piped stdout can drain`);
    }
    errors.push(...directGhErrors(relativePath, source));
    errors.push(...projectSyncCommandErrors(relativePath, source));
    if (!PLANNER_MARKER_LINE.test(source)) continue;
    stats.plannerFiles.push(relativePath);
    errors.push(...plannerErrors(relativePath, source));
  }
  return errors;
}

function main(root = path.resolve(__dirname, '..', '..')) {
  const files = listFiles(root);
  const stats = { plannerFiles: [] };
  const errors = checkFiles(root, files, stats);
  return { checked: files.length, plannerFiles: stats.plannerFiles, errors };
}

if (require.main === module) {
  const result = main();
  for (const error of result.errors) console.error(`FAIL [validate-js-guardrails]: ${error}`);
  if (result.errors.length) process.exitCode = 1;
  else console.log(`PASS [validate-js-guardrails]: ${result.checked} files parse; ${result.plannerFiles.length} read-only planner(s) clean`);
}

module.exports = { checkFiles, main, PLANNER_MARKER };
