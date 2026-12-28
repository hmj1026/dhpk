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
// explicit JSON_CLI_ENTRYPOINTS registry below and must exist.
// No copy call passes the raw dereference option (a literal false excepted):
// scripts/lib/copy-dereferenced.js is the one copy that resolves symlinks.
// Code under scripts/ names no retired client command (RETIRED_CLIENTS of
// scripts/lib/native-hosts.js); full-line comments may, a trailing comment is
// treated as code.
// An empty catch block holds a comment that says why the error does not matter.
// No file outside tests/ starts a Host CLI by its bare name: on a consumer's
// machine PATH can name a directory of the project. scripts/lib/host-executable.js
// is the one lookup; MAINTAINER_HOST_STARTS lists the release and CI tools that
// run in the dhpk checkout only.
//
//   node scripts/ci/validate-js-guardrails.js

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { RETIRED_CLIENTS } = require('../lib/native-hosts');

const PLANNER_MARKER = 'dhpk:read-only-planner';
const PLANNER_MARKER_LINE = new RegExp(`^// ${PLANNER_MARKER}\\b`, 'm');
const JSON_CLI_MARKER = 'dhpk:json-cli';
const JSON_CLI_MARKER_LINE = new RegExp(`^// ${JSON_CLI_MARKER}\\b`, 'm');
const PROCESS_EXIT = /\bprocess\.exit\s*\(/g;
// The repository-owned public JSON CLI entrypoints. The registry is explicit so
// that a diagnostic-only tool does not silently join the consumer CLI gate.
const JSON_CLI_ENTRYPOINTS = Object.freeze([
  Object.freeze({ name: 'dhpk-install', path: 'scripts/dhpk-install.js' }),
  Object.freeze({ name: 'dhpk-harness', path: 'scripts/dhpk-harness.js' }),
  Object.freeze({ name: 'source-gate', path: 'scripts/release/source-gate.js' }),
]);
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

const BARE_EMPTY_CATCH = /\bcatch\s*(?:\([^()]*\)\s*)?\{\s*\}/g;

const REGISTRY_MODULE = 'scripts/lib/native-hosts.js';
const HOST_LOOKUP_MODULE = 'scripts/lib/host-executable.js';
const BARE_HOST_START = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|runHostCliProbe|runHostCommand)\s*\(\s*['"`](?:claude|codex|grok|agy)['"`]\s*(?:,|\))/;
// Each tool runs with the dhpk checkout or a directory it made as the project.
const MAINTAINER_HOST_STARTS = Object.freeze([
  'scripts/ci/worker-context-benchmark.js',
  'scripts/lib/publication-conformance.js',
  'scripts/release/consumer-gate.js',
]);
// A whole command word: not a part of a longer name such as `<client>-logs`.
const RETIRED_CLIENT_WORDS = RETIRED_CLIENTS.map((client) => ({
  client,
  word: new RegExp(`(?<![\\w.-])${client}(?![\\w-]|\\.\\w)`),
}));

const COPY_MODULE = 'scripts/lib/copy-dereferenced.js';
const COPY_CALL = /\bcp(?:Sync)?\s*\(/g;
// A dereference key in the arguments of a copy call, unless its value is literally false.
const RAW_DEREFERENCE_KEY = /[{,]\s*(?:dereference\b|'dereference'|"dereference")(?=\s*[:,}])(?!\s*:\s*false\b)/;
const OPENING_BRACKETS = '([{';
const CLOSING_BRACKETS = ')]}';
// A slash after one of these (or at the start) opens a regular expression.
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|(?<![\w$.])return)\s*$/;
const COMMENT_AT = /\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
const STRING_AT = /'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"/y;
const REGEX_AT = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;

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

function jsonCliErrors(relativePath, source) {
  const exits = [...source.matchAll(PROCESS_EXIT)];
  if (exits.length === 0) return [];
  const entry = JSON_CLI_ENTRYPOINTS.find((candidate) => candidate.path === relativePath);
  if (entry) {
    return exits.map(({ index }) => (
      `${relativePath}:${source.slice(0, index).split('\n').length}: ${entry.name} JSON-emitting CLI must set process.exitCode so piped JSON can drain; process.exit() can truncate the document`
    ));
  }
  if (!JSON_CLI_MARKER_LINE.test(source)) return [];
  return [`${relativePath}: json-cli module calls process.exit(); set process.exitCode so piped stdout can drain`];
}

function missingEntrypointErrors(root) {
  return JSON_CLI_ENTRYPOINTS
    .filter((entry) => !fs.existsSync(path.join(root, entry.path)))
    .map((entry) => `${entry.path}: ${entry.name} JSON-emitting CLI entry point is missing; the pipe-drain protection cannot be verified`);
}

function directGhErrors(relativePath, source) {
  if (!relativePath.startsWith('scripts/') || relativePath === GH_MODULE) return [];
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  if (DIRECT_GH_SPAWN.test(code) || RUNNER_GH_CALL.test(code) || DOTTED_RUNNER_GH_CALL.test(code)) {
    return [`${relativePath}: starts gh directly; use ${GH_MODULE}`];
  }
  return [];
}

function retiredClientErrors(relativePath, source) {
  if (!relativePath.startsWith('scripts/') || relativePath === REGISTRY_MODULE) return [];
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  return RETIRED_CLIENT_WORDS
    .filter(({ word }) => word.test(code))
    .map(({ client }) => `${relativePath}: names the retired client ${client}; use the clients of NATIVE_HOSTS in ${REGISTRY_MODULE}`);
}

function bareHostStartErrors(relativePath, source) {
  if (relativePath.startsWith('tests/') || MAINTAINER_HOST_STARTS.includes(relativePath)) return [];
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  if (!BARE_HOST_START.test(code)) return [];
  return [`${relativePath}: starts a Host CLI by its bare name; resolve it with ${HOST_LOOKUP_MODULE}`];
}

function emptyCatchErrors(relativePath, source) {
  return [...source.matchAll(BARE_EMPTY_CATCH)].map(({ index }) => `${relativePath}:${source.slice(0, index).split('\n').length}: `
    + 'empty catch block hides the error; handle it, or write a comment in the block that says why it does not matter');
}

function matchAt(pattern, source, index) {
  pattern.lastIndex = index;
  const match = pattern.exec(source);
  return match ? match[0] : null;
}

// Index after the template literal that opens at `start`.
function templateEnd(source, start) {
  let index = start + 1;
  while (index < source.length && source[index] !== '`') {
    if (source.startsWith('${', index)) index = scanBrackets(source, index + 1).end;
    else index += source[index] === '\\' ? 2 : 1;
  }
  return index + 1;
}

// Reads from the bracket at `start` to its partner. Returns the end index and
// the code with comments and string contents removed.
function scanBrackets(source, start) {
  let code = '';
  let depth = 0;
  let index = start;
  while (index < source.length) {
    const char = source[index];
    const comment = matchAt(COMMENT_AT, source, index);
    const string = matchAt(STRING_AT, source, index);
    const regex = !comment && char === '/' && BEFORE_REGEX.test(code) ? matchAt(REGEX_AT, source, index) : null;
    if (comment) {
      code += ' ';
      index += comment.length;
    } else if (string) {
      code += string.slice(1, -1) === 'dereference' ? string : "''";
      index += string.length;
    } else if (regex || char === '`') {
      code += "''";
      index = regex ? index + regex.length : templateEnd(source, index);
    } else {
      code += char;
      index += 1;
      if (OPENING_BRACKETS.includes(char)) depth += 1;
      if (CLOSING_BRACKETS.includes(char)) depth -= 1;
      if (depth === 0) break;
    }
  }
  return { code, end: index };
}

function rawDereferenceErrors(relativePath, source) {
  const code = source.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '');
  const raw = [...code.matchAll(COPY_CALL)].some((call) => (
    RAW_DEREFERENCE_KEY.test(scanBrackets(code, call.index + call[0].length - 1).code)
  ));
  if (!raw) return [];
  return [`${relativePath}: copies with the raw dereference option; use copyDereferenced from ${COPY_MODULE}`];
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
    let source;
    try {
      source = fs.readFileSync(absolute, 'utf8');
    } catch (error) {
      errors.push(`${relativePath}: could not be read: ${error.message}`);
      continue;
    }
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
    errors.push(...jsonCliErrors(relativePath, source));
    errors.push(...directGhErrors(relativePath, source));
    errors.push(...retiredClientErrors(relativePath, source));
    errors.push(...bareHostStartErrors(relativePath, source));
    errors.push(...rawDereferenceErrors(relativePath, source));
    errors.push(...emptyCatchErrors(relativePath, source));
    if (!PLANNER_MARKER_LINE.test(source)) continue;
    stats.plannerFiles.push(relativePath);
    errors.push(...plannerErrors(relativePath, source));
  }
  return errors;
}

function main(root = path.resolve(__dirname, '..', '..')) {
  const files = [...new Set([...listFiles(root), ...JSON_CLI_ENTRYPOINTS.map((entry) => entry.path)])];
  const stats = { plannerFiles: [] };
  const errors = [...missingEntrypointErrors(root), ...checkFiles(root, files, stats)];
  return { checked: files.length, plannerFiles: stats.plannerFiles, errors };
}

if (require.main === module) {
  const result = main();
  for (const error of result.errors) console.error(`FAIL [validate-js-guardrails]: ${error}`);
  if (result.errors.length) process.exitCode = 1;
  else console.log(`PASS [validate-js-guardrails]: ${result.checked} files parse; ${result.plannerFiles.length} read-only planner(s) clean`);
}

module.exports = { checkFiles, main, PLANNER_MARKER };
