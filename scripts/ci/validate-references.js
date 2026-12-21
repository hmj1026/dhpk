#!/usr/bin/env node
'use strict';

// Reference-integrity CI guard for shipped harness Markdown. Checks 1, 2, 3, 6
// and 7 verify references resolve to real resources; check 8 requires each
// non-mirrored skill reference Markdown file to be named by another harness file;
// check 9 rejects the `/opsx:<name>` commands that OpenSpec 2.0 removed,
// in codex/ as well because its adapted projections have no canonical source text.
//
// Check 3 is deliberately scoped to `${CLAUDE_PLUGIN_ROOT}/…`-anchored paths:
// those make an unambiguous claim that the path resolves inside the installed
// plugin, so a dangling one is a real defect. Bare `scripts/…` / `hooks/…`
// mentions in skill prose are ambiguous, illustrative, or consumer-side, and
// resolving them root-relative yields false positives.
//
//   node scripts/ci/validate-references.js     print findings, exit 1 on any
//
// Check 2 covers `/dhpk:<name>` and the bare `dhpk:<name>` form (code-span or
// whitespace/`(`/start-led, so URLs and longer identifiers are not matched), so
// a renamed skill cannot linger as "`dhpk:old-name`". Check 7 requires the first
// segment (followed by `/`) of a bare or `${CLAUDE_PLUGIN_ROOT}/`-anchored `skills/<name>/...`
// token to be an existing `skills/<name>/` directory; consumer/external paths
// (`.claude/skills/`, `plugins/*/skills/`, `~/…/skills/`) and placeholders or
// globs are skipped. Besides the harness Markdown, agent-traps/ and root
// README*.md are scanned (CHANGELOG, docs/, openspec/ are historical, not scanned).
// Also exports `scanRepo` / `scanText` so tests can exercise reference
// resolution against the real tree and synthetic fixtures.

const fs = require('fs');
const path = require('path');
const {
  buildReferenceRegistry,
  resolveReference,
  extractNaturalLanguageReferences,
} = require('../lib/reference-registry');

const ROOT = path.join(__dirname, '..', '..');
const p = (...s) => path.join(ROOT, ...s);
const WHITELIST_PATH = p('scripts', 'ci', 'reference-integrity-whitelist.json');
const RESOURCE_COPIES_PATH = p('manifests', 'skill-resource-copies.json');
const REFERENCE_REGISTRY = buildReferenceRegistry(ROOT);
const NAME_TOKEN_CHAR_RE = /[\p{L}\p{N}_.-]/u;

function walk(dir, test) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(fp, test));
    else if (test(fp)) out.push(fp);
  }
  return out;
}

const isMarkdown = (fp) => fp.endsWith('.md');
const relPath = (fp) => path.relative(ROOT, fp).split(path.sep).join('/');

// Shipped harness markdown: skills/, commands/, agents/, rules/, and each
// modules/<id>/{skills,commands,agents}. This is the scan set for resource checks.
function harnessFiles() {
  const files = [];
  for (const d of ['skills', 'commands', 'agents', 'rules']) {
    files.push(...walk(p(d), isMarkdown));
  }
  files.push(...walk(p('agent-traps'), isMarkdown));
  for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (e.isFile() && /^README.*\.md$/.test(e.name)) files.push(path.join(ROOT, e.name));
  }
  const modulesDir = p('modules');
  if (fs.existsSync(modulesDir)) {
    for (const e of fs.readdirSync(modulesDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      for (const sub of ['skills', 'commands', 'agents']) {
        files.push(...walk(path.join(modulesDir, e.name, sub), isMarkdown));
      }
    }
  }
  return files;
}

function loadWhitelist() {
  if (!fs.existsSync(WHITELIST_PATH)) return { rules_refs: [] };
  return JSON.parse(fs.readFileSync(WHITELIST_PATH, 'utf8'));
}

function loadResourceCopyFiles() {
  let text;
  try {
    text = fs.readFileSync(RESOURCE_COPIES_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw new Error(`unable to read ${relPath(RESOURCE_COPIES_PATH)}: ${error.message}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON in ${relPath(RESOURCE_COPIES_PATH)}: ${error.message}`);
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    !manifest.files ||
    typeof manifest.files !== 'object' ||
    Array.isArray(manifest.files)
  ) {
    throw new Error(`invalid ${relPath(RESOURCE_COPIES_PATH)}: expected a files object`);
  }
  return new Set(Object.keys(manifest.files));
}

function readHarnessMarkdown(fp) {
  try {
    return fs.readFileSync(fp, 'utf8');
  } catch (error) {
    throw new Error(`unable to read harness Markdown ${relPath(fp)}: ${error.message}`);
  }
}

function characterBefore(text, index) {
  const last = text.charCodeAt(index - 1);
  if (last >= 0xdc00 && last <= 0xdfff && index > 1) {
    const prior = text.charCodeAt(index - 2);
    if (prior >= 0xd800 && prior <= 0xdbff) return text.slice(index - 2, index);
  }
  return text.slice(index - 1, index);
}

function characterAfter(text, index) {
  const first = text.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return text.slice(index, index + 2);
  }
  return text.slice(index, index + 1);
}

function hasWholeFilenameMention(text, fileName) {
  let index = text.indexOf(fileName);
  while (index !== -1) {
    const end = index + fileName.length;
    if (
      !NAME_TOKEN_CHAR_RE.test(characterBefore(text, index)) &&
      !NAME_TOKEN_CHAR_RE.test(characterAfter(text, end))
    ) {
      return true;
    }
    index = text.indexOf(fileName, index + 1);
  }
  return false;
}

function checkReferenceReachability(files, contents, resourceCopyFiles) {
  const markdownFiles = files.filter((fp) => !resourceCopyFiles.has(relPath(fp)));
  const candidates = markdownFiles.filter((fp) =>
    /^skills\/[^/]+\/references\/.+\.md$/.test(relPath(fp))
  );
  const findings = [];

  for (const candidate of candidates) {
    const fileName = path.basename(candidate);
    const isMentioned = markdownFiles.some((mentioner) =>
      mentioner !== candidate && hasWholeFilenameMention(contents.get(mentioner), fileName)
    );
    if (!isMentioned) {
      findings.push({
        file: relPath(candidate),
        check: 8,
        detail: `no other harness Markdown mentions ${fileName}`,
      });
    }
  }
  return findings;
}

// Strip trailing punctuation (markdown/prose noise) that regex token capture
// picks up: closing backticks, quotes, brackets, sentence punctuation.
function stripTrailingPunct(tok) {
  return tok.replace(/[.,;:!?)\]}'"`]+$/, '');
}

// --- Check 1: @rules/<file> ------------------------------------------------

function extractRulesRefs(text) {
  const found = [];
  const re = /@rules\/([^\s`)"'*]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const target = stripTrailingPunct(m[1]);
    if (!target || target.includes('<') || target.includes('>')) continue;
    found.push(target);
  }
  return found;
}

function isConsumerOverride(target) {
  return /-project\.md$/.test(target);
}

function isWhitelistedRulesRef(whitelist, file, target) {
  return whitelist.rules_refs.some((w) => w.file === file && w.target === `@rules/${target}`);
}

function checkRulesRefs(relFile, text, whitelist) {
  const findings = [];
  for (const target of extractRulesRefs(text)) {
    if (isConsumerOverride(target)) continue;
    if (fs.existsSync(p('rules', target))) continue;
    if (isWhitelistedRulesRef(whitelist, relFile, target)) continue;
    findings.push({
      file: relFile,
      check: 1,
      detail: `@rules/${target} does not resolve to rules/${target}`,
    });
  }
  return findings;
}

// --- Check 2: /dhpk:<name> --------------------------------------------------

function extractDhpkRefs(text) {
  const found = [];
  // Slash form, or bare form led by start/whitespace/`(`/backtick (not a URL
  // or part of a longer identifier).
  const re = /(?:\/dhpk:|(?:^|[\s(`])dhpk:)([a-z0-9-]+)(:?)/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[2] === ':') continue; // e.g. /dhpk:opsx:<name> — namespaced, skip
    found.push({ name: m[1], bare: !m[0].startsWith('/') });
  }
  return found;
}

function referenceIndex(files) {
  const names = new Set();
  for (const file of files) {
    const match = /^(?:modules\/[^/]+\/)?(?:commands\/([^/]+)\.md|skills\/([^/]+)\/SKILL\.md)$/.exec(relPath(file));
    if (match) names.add(match[1] || match[2]);
  }
  return { whitelist: loadWhitelist(), dhpkRefResolves: (name) => names.has(name) };
}

function isWhitelistedDhpkRef(whitelist, file, target) {
  return (whitelist.dhpk_refs || []).some((w) => w.file === file && w.target === target);
}

function checkDhpkRefs(relFile, text, whitelist, dhpkRefResolves) {
  const findings = [];
  for (const { name, bare } of extractDhpkRefs(text)) {
    if (dhpkRefResolves(name)) continue;
    // Bare `dhpk:<name>` is also the Task subagent_type namespace.
    if (bare && fs.existsSync(p('agents', `${name}.md`))) continue;
    if (isWhitelistedDhpkRef(whitelist, relFile, `${bare ? '' : '/'}dhpk:${name}`)) continue;
    findings.push({
      file: relFile,
      check: 2,
      detail: `${bare ? '' : '/'}dhpk:${name} does not resolve to any commands/${name}.md or skills/${name}/SKILL.md`,
    });
  }
  return findings;
}

// --- Check 3: explicit ${CLAUDE_PLUGIN_ROOT}/ path refs ---------------------

function isConsumerPath(rel) {
  return (
    rel.startsWith('.claude/') ||
    rel.startsWith('$CLAUDE_PROJECT_DIR') ||
    rel.startsWith('~/') ||
    rel.startsWith('node_modules/') ||
    rel.startsWith('/')
  );
}

function extractPathRefs(text) {
  const found = [];
  const seen = new Set();
  let m;
  const rootRe = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s`)"'*]+)/g;
  while ((m = rootRe.exec(text)) !== null) {
    const target = stripTrailingPunct(m[1]);
    if (!target || target.includes('<') || target.includes('>')) continue; // placeholder
    if (isConsumerPath(target) || seen.has(target)) continue;
    seen.add(target);
    found.push(target);
  }
  return found;
}

function checkPathRefs(relFile, text) {
  const findings = [];
  for (const target of extractPathRefs(text)) {
    if (fs.existsSync(p(target))) continue;
    findings.push({ file: relFile, check: 3, detail: `path ref '${target}' does not exist` });
  }
  return findings;
}

// --- Check 7: skills/<name>/ first segment must be a real skill dir -------

// Bare `skills/<name>/...` or `${CLAUDE_PLUGIN_ROOT}/skills/<name>/...`. A `/`,
// `.`, `~`, `-` or word char before `skills/` means a longer path such as
// `.claude/skills/`, `.agents/skills/`, `.codex/skills/`, `~/x/skills/` or
// `plugins/*/skills/` (external or consumer-side), so only a clean boundary or
// the plugin-root anchor counts. Placeholders/globs (`<name>`, `*`, `{a,b}`)
// fail the kebab-case test and are skipped.
function extractSkillDirRefs(text) {
  const found = new Set();
  const re = /(?:^|[^\w./~-]|\$\{CLAUDE_PLUGIN_ROOT\}\/)skills\/([^\s/`)"'\]]+)\//gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (/^[a-z0-9][a-z0-9-]*$/.test(m[1])) found.add(m[1]);
  }
  return [...found];
}

function checkSkillDirRefs(relFile, text) {
  const findings = [];
  for (const name of extractSkillDirRefs(text)) {
    if (fs.existsSync(p('skills', name))) continue;
    findings.push({ file: relFile, check: 7, detail: `skills/${name}/ does not exist` });
  }
  return findings;
}

// --- Check 6: imperative natural-language capability handoffs --------------
// Markdown frequently names a Skill-tool capability without a slash command,
// e.g. "Invoke the `dhpk-opsx-load-context` skill". These handoffs are part of
// the same registry as /dhpk refs. An unresolved name is allowed only when the
// sentence explicitly marks it as an optional provider/capability; optionality
// is visible to the reader and cannot be inferred from a missing executable.
function checkNaturalLanguageRefs(relFile, text) {
  const findings = [];
  for (const ref of extractNaturalLanguageReferences(text)) {
    if (resolveReference(REFERENCE_REGISTRY, ref.name)) continue;
    if (ref.optional) continue;
    findings.push({
      file: relFile,
      check: 6,
      line: ref.line,
      detail: `natural-language handoff '${ref.name}' does not resolve to a canonical capability or explicit optional provider`,
    });
  }
  return findings;
}

// --- Check 9: removed OpenSpec slash commands ------------------------------
// OpenSpec 2.0 dropped `/opsx:<name>`; the `openspec-*` skills exist in 1.x and
// 2.x. The `/opsx:*` wildcard and `<name>` placeholders may describe 1.x.

function checkOpsxCommands(relFile, text) {
  return text.split('\n').flatMap((line, index) => [...line.matchAll(/\/opsx:[a-z][a-z-]*/g)].map(([token]) => ({
    file: relFile,
    check: 9,
    line: index + 1,
    detail: `${token} was removed in OpenSpec 2.0; name the matching openspec-* skill`,
  })));
}

// --- Public API -------------------------------------------------------------

let defaultReferenceIndex;

function getDefaultReferenceIndex() {
  if (defaultReferenceIndex === undefined) defaultReferenceIndex = referenceIndex(harnessFiles());
  return defaultReferenceIndex;
}

function scanText(relFile, text, { whitelist, dhpkRefResolves } = getDefaultReferenceIndex()) {
  return [
    ...checkRulesRefs(relFile, text, whitelist),
    ...checkDhpkRefs(relFile, text, whitelist, dhpkRefResolves),
    ...checkPathRefs(relFile, text),
    ...checkSkillDirRefs(relFile, text),
    ...checkNaturalLanguageRefs(relFile, text),
    ...checkOpsxCommands(relFile, text),
  ];
}

function scanRepo() {
  const findings = [];
  const files = harnessFiles();
  const index = referenceIndex(files);
  const contents = new Map(files.map((fp) => [fp, readHarnessMarkdown(fp)]));
  for (const fp of files) {
    findings.push(...scanText(relPath(fp), contents.get(fp), index));
  }
  for (const fp of walk(p('codex'), isMarkdown)) {
    findings.push(...checkOpsxCommands(relPath(fp), readHarnessMarkdown(fp)));
  }
  findings.push(...checkReferenceReachability(files, contents, loadResourceCopyFiles()));
  return findings;
}

function formatFinding(f) {
  const loc = f.line ? `${f.file}:${f.line}` : f.file;
  return `FAIL [check ${f.check}] ${loc}: ${f.detail}`;
}

function main() {
  let findings;
  try {
    findings = scanRepo();
  } catch (error) {
    console.error(`FAIL [reference-integrity]: ${error.message}`);
    return 1;
  }
  if (findings.length === 0) {
    console.log('PASS [reference-integrity]: all checked references resolve.');
    return 0;
  }
  for (const f of findings) console.error(formatFinding(f));
  console.error(`FAIL [reference-integrity]: ${findings.length} finding(s).`);
  return 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { scanRepo, scanText, harnessFiles, checkNaturalLanguageRefs };
