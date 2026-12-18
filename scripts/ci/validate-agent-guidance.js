#!/usr/bin/env node
'use strict';

// Mechanical CI guardrails for repository agent-facing guidance, replacing
// prose rules from AGENTS.md, writing-for-agents.md, openspec-authoring.md,
// and docs/README.md.
//
// Checks:
//   1. Root guidance entrypoint symlinks (CLAUDE.md, codex/AGENTS.md,
//      cursor/AGENTS.md) and AGENTS.md non-GitNexus line budget (<= 50 lines).
//   2. Relative Markdown links and #anchors in active guidance/rules/contracts
//      resolve on disk, and versioned docs do not link into gitignored local
//      directories (docs/design/, docs/evidence/, openspec/changes/).
//   3. No tracked files under docs/superpowers/ (OpenSpec storage override).
//   4. Every tests/install-*.test.js and tests/*-darwin.test.js is classified
//      in MACOS_INSTALLER_FILES or LINUX_ONLY_INSTALLER_FILES.
//   5. The rules/model-economics.md tier table matches agents/<role>.md
//      model/effort; no numbered `<rulefile> rule <N>` cross-references; docs
//      that claim `<script>.js ... --help` name a script whose --help exits 0.
//   6. Optional --check-commits <range> rejects author/tool/agent/model
//      attribution trailers or lines in commit messages.
//
// Usage:
//   node scripts/ci/validate-agent-guidance.js [--root <dir>] [--check-commits <range>]

const { execFileSync, execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { mapWithConcurrency } = require('../lib/release-probe-batch');

const ROOT = path.resolve(__dirname, '..', '..');
const MAX_ROOT_GUIDANCE_LINES = 50;

const EXPECTED_SYMLINKS = Object.freeze([
  Object.freeze({ link: 'CLAUDE.md', target: 'AGENTS.md' }),
  Object.freeze({ link: 'codex/AGENTS.md', target: '../AGENTS.md' }),
  Object.freeze({ link: 'cursor/AGENTS.md', target: '../AGENTS.md' }),
]);

const IGNORED_LOCAL_DOC_PREFIXES = Object.freeze([
  'docs/design/',
  'docs/evidence/',
  'openspec/changes/',
]);

const COMMIT_ATTRIBUTION_PATTERNS = Object.freeze([
  { re: /^(?:co-authored-by|signed-off-by|generated-by):/im, label: 'disallowed trailer (Co-authored-by / Signed-off-by / Generated-by)' },
  { re: /\bgenerated (?:with|by)\s+(?:claude|codex|cursor|chatgpt|copilot|gemini|antigravity|ai)\b/i, label: 'tool/agent/model attribution line' },
]);

function stripGitNexusBlock(text) {
  return String(text || '').replace(/<!--\s*gitnexus:start\s*-->[\s\S]*?<!--\s*gitnexus:end\s*-->\s*/m, '');
}

function stripFencedCodeAndInlineCode(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        out.push('');
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        out.push('');
        continue;
      }
    }
    if (inFence) {
      out.push('');
      continue;
    }
    out.push(line.replace(/`[^`]*`/g, ''));
  }
  return out.join('\n');
}

function githubSlug(headingText) {
  return String(headingText || '')
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function collectAnchors(markdownText) {
  const anchors = new Set();
  const seen = new Map();
  const lines = String(markdownText || '').split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.matchAll(/<a\s+[^>]*\bid=["']([^"']+)["'][^>]*>/gi)) {
      anchors.add(match[1].toLowerCase());
    }
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (!heading) continue;
    const base = githubSlug(heading[1]);
    if (!base) continue;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function readCache() {
  function memoize(load) {
    const values = new Map();
    return (file) => {
      if (!values.has(file)) values.set(file, load(file));
      return values.get(file);
    };
  }
  return {
    read: memoize((file) => fs.readFileSync(file, 'utf8')),
    list: memoize((dir) => fs.readdirSync(dir, { withFileTypes: true })),
  };
}

function checkRootGuidance(root, { maxRootLines = MAX_ROOT_GUIDANCE_LINES } = {}, cache = readCache()) {
  const errors = [];
  const agentsPath = path.join(root, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) {
    errors.push('AGENTS.md: root guidance entrypoint is missing');
    return errors;
  }
  const content = cache.read(agentsPath);
  const nonGitNexus = stripGitNexusBlock(content).trim();
  const lineCount = nonGitNexus ? nonGitNexus.split(/\r?\n/).length : 0;
  if (lineCount > maxRootLines) {
    errors.push(`AGENTS.md: ${lineCount} non-GitNexus lines exceeds budget of ${maxRootLines}`);
  }
  for (const { link, target } of EXPECTED_SYMLINKS) {
    const absLink = path.join(root, link);
    let stat;
    try {
      stat = fs.lstatSync(absLink);
    } catch (_) {
      errors.push(`${link}: missing relative symlink to ${target}`);
      continue;
    }
    if (!stat.isSymbolicLink()) {
      errors.push(`${link}: must be a relative symlink to ${target}, not a regular file`);
      continue;
    }
    const actual = fs.readlinkSync(absLink);
    if (actual !== target) {
      errors.push(`${link}: symlink target '${actual}' must be '${target}'`);
    }
  }
  return errors;
}

function collectGuidanceDocs(root, cache) {
  const rels = [];
  for (const file of ['AGENTS.md', 'docs/README.md', 'codex/guidance.md']) {
    if (fs.existsSync(path.join(root, file))) rels.push(file);
  }
  for (const dir of ['docs/agent-guidance', 'docs/contracts', 'rules']) {
    const absDir = path.join(root, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of cache.list(absDir)) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        rels.push(`${dir}/${entry.name}`);
      }
    }
  }
  return rels.sort();
}

function checkGuidanceLinks(root, cache = readCache()) {
  const errors = [];
  const anchorCache = new Map();
  const docs = collectGuidanceDocs(root, cache);

  const getAnchors = (absPath) => {
    if (!anchorCache.has(absPath)) {
      anchorCache.set(absPath, collectAnchors(cache.read(absPath)));
    }
    return anchorCache.get(absPath);
  };

  for (const relFile of docs) {
    const absFile = path.join(root, relFile);
    const cleaned = stripFencedCodeAndInlineCode(cache.read(absFile));
    const lines = cleaned.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const match of line.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const rawTarget = match[1];
        if (/^(?:https?:|mailto:|file:|#)/i.test(rawTarget)) continue;
        if (rawTarget.includes('${') || rawTarget.includes('<') || rawTarget.includes('>')) continue;

        const [targetPathPart, anchorPart] = rawTarget.split('#');
        if (!targetPathPart) continue;
        const resolvedAbs = path.resolve(path.dirname(absFile), targetPathPart);
        const resolvedRel = path.relative(root, resolvedAbs).split(path.sep).join('/');

        for (const ignoredPrefix of IGNORED_LOCAL_DOC_PREFIXES) {
          if (resolvedRel === ignoredPrefix.slice(0, -1) || resolvedRel.startsWith(ignoredPrefix)) {
            errors.push(`${relFile}:${idx + 1}: versioned guidance links into local-only ignored directory '${resolvedRel}'`);
          }
        }

        if (!fs.existsSync(resolvedAbs)) {
          errors.push(`${relFile}:${idx + 1}: broken link '${rawTarget}' (resolved '${resolvedRel}' does not exist)`);
          continue;
        }
        if (anchorPart && resolvedAbs.endsWith('.md')) {
          const anchors = getAnchors(resolvedAbs);
          if (!anchors.has(anchorPart.toLowerCase())) {
            errors.push(`${relFile}:${idx + 1}: broken anchor '${rawTarget}' (heading '#${anchorPart}' not found in '${resolvedRel}')`);
          }
        }
      }
    });
  }
  return { checkedDocs: docs.length, errors };
}

function checkNoTrackedSuperpowers(root) {
  const errors = [];
  try {
    const tracked = execFileSync('git', ['ls-files', '--', 'docs/superpowers'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (tracked) {
      for (const rel of tracked.split(/\r?\n/).filter(Boolean)) {
        errors.push(`${rel}: docs/superpowers/ must not be tracked; store accepted specs in openspec/specs/ and local plans in docs/design/`);
      }
    }
  } catch (_) {
    // Not a git checkout (synthetic fixture without .git) — fall back to filesystem check.
    if (fs.existsSync(path.join(root, 'docs', 'superpowers'))) {
      errors.push('docs/superpowers: directory must not exist in repository; use openspec/specs/ or local docs/design/');
    }
  }
  return errors;
}

function checkInstallerTestClassification(root) {
  const errors = [];
  const manifestPath = path.join(root, 'tests', '_lib', 'macos-installer-files.js');
  const testsDir = path.join(root, 'tests');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(testsDir)) return errors;

  delete require.cache[require.resolve(manifestPath)];
  const { MACOS_INSTALLER_FILES, LINUX_ONLY_INSTALLER_FILES } = require(manifestPath);
  const macosSet = new Set((MACOS_INSTALLER_FILES || []).map((entry) => entry.file));
  const linuxSet = new Set(LINUX_ONLY_INSTALLER_FILES || []);

  for (const file of macosSet) {
    if (linuxSet.has(file)) {
      errors.push(`tests/_lib/macos-installer-files.js: '${file}' appears in both MACOS_INSTALLER_FILES and LINUX_ONLY_INSTALLER_FILES`);
    }
    if (!fs.existsSync(path.join(root, file))) {
      errors.push(`tests/_lib/macos-installer-files.js: MACOS_INSTALLER_FILES entry '${file}' does not exist`);
    }
  }
  for (const file of linuxSet) {
    if (!fs.existsSync(path.join(root, file))) {
      errors.push(`tests/_lib/macos-installer-files.js: LINUX_ONLY_INSTALLER_FILES entry '${file}' does not exist`);
    }
  }

  for (const entry of fs.readdirSync(testsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!/^install-.*\.test\.js$/.test(entry.name) && !/-darwin\.test\.js$/.test(entry.name)) continue;
    const rel = `tests/${entry.name}`;
    if (!macosSet.has(rel) && !linuxSet.has(rel)) {
      errors.push(`${rel}: installer/darwin suite must be classified in MACOS_INSTALLER_FILES or LINUX_ONLY_INSTALLER_FILES (tests/_lib/macos-installer-files.js)`);
    }
  }
  return errors;
}

function validateCommitMessage(message) {
  const errors = [];
  const text = String(message || '');
  for (const { re, label } of COMMIT_ATTRIBUTION_PATTERNS) {
    if (re.test(text)) {
      errors.push(`commit message contains ${label}`);
    }
  }
  return errors;
}

function checkCommitRange(root, range) {
  const errors = [];
  const raw = execFileSync('git', ['log', '--format=%H%x1f%B%x1e', range], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  for (const record of raw.split('\x1e').filter((entry) => entry.trim())) {
    const [sha, body = ''] = record.split('\x1f');
    const shortSha = sha.trim().slice(0, 10);
    for (const err of validateCommitMessage(body)) {
      errors.push(`commit ${shortSha}: ${err}`);
    }
  }
  return errors;
}

function frontmatterOf(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return match ? match[1] : '';
}

function checkModelTierTable(root, cache = readCache()) {
  const errors = [];
  const tablePath = path.join(root, 'rules', 'model-economics.md');
  if (!fs.existsSync(tablePath)) return errors;
  const lines = cache.read(tablePath).split(/\r?\n/);
  lines.forEach((line, idx) => {
    const row = /^\|([^|]+)\|\s*([a-z]+)\s*@\s*([a-z]+)\s*\|/.exec(line);
    if (!row) return;
    const claimed = `${row[2]} @ ${row[3]}`;
    for (const [, role] of row[1].matchAll(/`([^`]+)`/g)) {
      const agentPath = path.join(root, 'agents', `${role}.md`);
      if (!fs.existsSync(agentPath)) continue;
      const frontmatter = frontmatterOf(cache.read(agentPath));
      const model = /^model:\s*(\S+)/m.exec(frontmatter)?.[1];
      const effort = /^effort:\s*(\S+)/m.exec(frontmatter)?.[1];
      const actual = `${model} @ ${effort}`;
      if (actual !== claimed) {
        errors.push(`rules/model-economics.md:${idx + 1}: tier table says '${role}' is ${claimed} but agents/${role}.md declares ${actual}; update the row in rules/model-economics.md (split the row if roles differ) to match the agent frontmatter`);
      }
    }
  });
  return errors;
}

const NUMBERED_REFERENCE_DIRS = Object.freeze(['scripts/hooks', 'hooks', 'rules', 'skills', 'agents']);
const NUMBERED_REFERENCE_EXTENSIONS = Object.freeze(['.md', '.sh', '.js', '.json', '.toml', '.yaml', '.yml', '.txt', '.py']);

function collectTextFiles(root, relDir, cache, files = []) {
  const absDir = path.join(root, relDir);
  if (!fs.existsSync(absDir)) return files;
  for (const entry of cache.list(absDir)) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      collectTextFiles(root, rel, cache, files);
    } else if (entry.isFile() && NUMBERED_REFERENCE_EXTENSIONS.includes(path.extname(entry.name))) {
      files.push(rel);
    }
  }
  return files;
}

function checkNumberedRuleReferences(root, cache = readCache()) {
  const errors = [];
  const rulesDir = path.join(root, 'rules');
  if (!fs.existsSync(rulesDir)) return errors;
  const names = cache.list(rulesDir).map((entry) => entry.name)
    .filter((name) => name.endsWith('.md'))
    .map((name) => name.slice(0, -3).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (names.length === 0) return errors;
  const pattern = new RegExp(`(?:${names.join('|')})(?:\\.md)?\`?\\s+rule\\s+\\d+`, 'i');
  for (const dir of NUMBERED_REFERENCE_DIRS) {
    for (const rel of collectTextFiles(root, dir, cache)) {
      cache.read(path.join(root, rel)).split(/\r?\n/).forEach((line, idx) => {
        const match = pattern.exec(line);
        if (match) {
          errors.push(`${rel}:${idx + 1}: numbered rule reference '${match[0]}' drifts when rules are reordered; cite the rule title instead of its number`);
        }
      });
    }
  }
  return errors;
}

const SECTION_POINTER_DIRS = Object.freeze(['rules', 'skills', 'agents', 'commands', 'agent-traps', 'modules']);

function collectMarkdownFiles(root, relDir, cache, files = [], errors = []) {
  const absDir = path.join(root, relDir);
  if (!fs.existsSync(absDir)) return { files, errors };
  let entries;
  try {
    entries = cache.list(absDir);
  } catch (error) {
    errors.push(`${relDir}: unable to list Markdown files: ${error.message}`);
    return { files, errors };
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      collectMarkdownFiles(root, rel, cache, files, errors);
    } else if (entry.isFile() && path.extname(entry.name) === '.md') {
      files.push(rel);
    }
  }
  return { files, errors };
}

function markdownLinesOutsideFences(markdownText) {
  const outside = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of String(markdownText || '').split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!inFence) {
        inFence = true;
        fenceChar = marker[1][0];
        fenceLen = marker[1].length;
      } else if (marker[1][0] === fenceChar && marker[1].length >= fenceLen && /^\s*(?:`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      outside.push(false);
    } else {
      outside.push(!inFence);
    }
  }
  return outside;
}

function collectSectionHeadings(markdownText) {
  const headings = [];
  const lines = String(markdownText || '').split(/\r?\n/);
  const outside = markdownLinesOutsideFences(markdownText);
  for (let index = 0; index < lines.length; index += 1) {
    if (!outside[index]) continue;
    const match = lines[index].match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (match) headings.push(match[1]);
  }
  return headings;
}

function sectionPathCandidates(line) {
  const candidates = [];
  const occupied = [];
  const add = (start, end, filePath, linkTarget = null) => {
    let suffixAt = end;
    if (linkTarget === null && line[suffixAt] === '`') suffixAt += 1;
    const suffix = line.slice(suffixAt);
    const direct = suffix.match(/^ *§/);
    const wrapped = /^ *$/.test(suffix);
    if (!direct && !wrapped) return;
    candidates.push({
      start,
      end: suffixAt,
      filePath,
      linkTarget,
      pointerAt: direct ? suffixAt + direct[0].length - 1 : null,
      wrapped,
    });
  };

  for (const match of line.matchAll(/\[([^\]\n]*?\.md)\]\(([^)\n]*)\)/g)) {
    add(match.index, match.index + match[0].length, match[1], match[2]);
    occupied.push([match.index, match.index + match[0].length]);
  }
  for (const match of line.matchAll(/`([^`\n]+?\.md)`/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (occupied.some(([left, right]) => start < right && end > left)) continue;
    add(start, end, match[1]);
    occupied.push([start, end]);
  }
  for (const match of line.matchAll(/[^\s`()[\]<>]+\.md/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (occupied.some(([left, right]) => start < right && end > left)) continue;
    if (start > 0 && !/\s/.test(line[start - 1])) continue;
    add(start, end, match[0]);
  }
  return candidates.sort((left, right) => left.start - right.start);
}

function sectionPointerTexts(line, pointerAt) {
  const pointers = [];
  let start = pointerAt + 1;
  while (start <= line.length) {
    while (line[start] === ' ') start += 1;
    let end = line.length;
    let continuationAt = -1;
    for (let index = start; index < line.length; index += 1) {
      if (line.startsWith(' and §', index)) {
        end = index;
        continuationAt = index + ' and §'.length - 1;
        break;
      }
      if (line.startsWith(' — ', index)) { end = index; break; }
      if (line[index] === ';' || line[index] === ',' || line[index] === ')' || line[index] === '`') { end = index; break; }
      if (line[index] === '.' && (index + 1 === line.length || line[index + 1] === ' ')) { end = index; break; }
    }
    const text = line.slice(start, end).trim().replace(/^['"“”‘’]+|['"“”‘’]+$/gu, '').trim();
    pointers.push({ text, pointerAt });
    if (continuationAt < 0) break;
    pointerAt = continuationAt;
    start = pointerAt + 1;
  }
  return pointers;
}

function normalizeSectionText(text) {
  return String(text || '').toLowerCase().replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
}

function isWithinDirectory(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function sectionTargetCandidates(root, sourceRel, filePath, linkTarget) {
  const requestedPath = (linkTarget === null ? filePath : linkTarget).trim().replace(/^<|>$/g, '').replace(/[?#].*$/, '');
  if (requestedPath.startsWith('.claude/') || requestedPath.startsWith('~/') || requestedPath.startsWith('/')) {
    return { skipped: true, candidates: [] };
  }
  const rootRelativePath = requestedPath.replace(/^\$\{[^}]+\}\//, '').replace(/^@/, '').replace(/^\/+/, '');
  const sourceDir = path.dirname(path.join(root, sourceRel));
  const candidates = [path.resolve(sourceDir, requestedPath)];
  candidates.push(path.resolve(root, rootRelativePath));
  const segments = sourceRel.split('/');
  if (segments[0] === 'skills' && segments[1] && segments[1] !== '.' && segments[1] !== '..') {
    candidates.push(path.resolve(root, 'skills', segments[1], rootRelativePath));
  }
  return { skipped: false, candidates: [...new Set(candidates)] };
}

function resolveSectionPointerTarget(root, sourceRel, filePath, linkTarget) {
  const rootAbs = path.resolve(root);
  const realRoot = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const candidates = sectionTargetCandidates(rootAbs, sourceRel, filePath, linkTarget);
  if (candidates.skipped) return { skipped: true };
  let displayPath = '';
  for (const candidate of candidates.candidates) {
    displayPath = path.relative(rootAbs, candidate) || path.basename(candidate);
    if (!isWithinDirectory(rootAbs, candidate)) return { outside: true, displayPath };
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return { unavailable: true, displayPath, error };
    }
    if (!stat.isFile()) continue;
    let actualPath;
    try {
      actualPath = fs.realpathSync(candidate);
    } catch (error) {
      return { unavailable: true, displayPath, error };
    }
    if (!isWithinDirectory(realRoot, actualPath)) {
      return { outside: true, displayPath: path.relative(realRoot, actualPath) };
    }
    return { path: actualPath, displayPath: path.relative(realRoot, actualPath) };
  }
  return { missing: true, displayPath };
}

function checkSectionPointers(root, cache = readCache()) {
  const errors = [];
  const files = [];
  for (const dir of SECTION_POINTER_DIRS) collectMarkdownFiles(root, dir, cache, files, errors);
  const rootAbs = path.resolve(root);
  const headingsByPath = new Map();
  for (const sourceRel of files.sort()) {
    const sourceAbs = path.join(rootAbs, sourceRel);
    let content;
    try {
      content = cache.read(sourceAbs);
    } catch (error) {
      errors.push(`${sourceRel}: unable to read Markdown file: ${error.message}`);
      continue;
    }
    const lines = String(content).split(/\r?\n/);
    const outside = markdownLinesOutsideFences(content);
    for (let index = 0; index < lines.length; index += 1) {
      if (!outside[index]) continue;
      const candidates = sectionPathCandidates(lines[index]);
      for (const candidate of candidates) {
        let pointerAt = candidate.pointerAt;
        let pointerLine = lines[index];
        let pointerLineNumber = index + 1;
        if (candidate.wrapped) {
          if (index + 1 >= lines.length || !outside[index + 1]) continue;
          const nextPointer = lines[index + 1].match(/^\s*§/);
          if (!nextPointer) continue;
          pointerLine = lines[index + 1];
          pointerLineNumber = index + 2;
          pointerAt = nextPointer[0].length - 1;
        }
        for (const pointer of sectionPointerTexts(pointerLine, pointerAt)) {
          const target = resolveSectionPointerTarget(rootAbs, sourceRel, candidate.filePath, candidate.linkTarget);
          if (target.skipped) continue;
          if (target.unavailable) {
            errors.push(`${target.displayPath}: unable to read Markdown target: ${target.error.message}`);
            continue;
          }
          const targetRel = target.displayPath || candidate.filePath;
          const error = `${sourceRel}:${pointerLineNumber}: section pointer '§${pointer.text}' matches no heading in ${targetRel}; cite an existing heading of that file`;
          if (target.outside || target.missing) {
            errors.push(error);
            continue;
          }
          let headings = headingsByPath.get(target.path);
          if (!headings) {
            try {
              headings = collectSectionHeadings(cache.read(target.path)).map(normalizeSectionText).filter(Boolean);
              headingsByPath.set(target.path, headings);
            } catch (readError) {
              errors.push(`${target.displayPath}: unable to read Markdown target: ${readError.message}`);
              continue;
            }
          }
          const normalizedPointer = normalizeSectionText(pointer.text);
          const matches = normalizedPointer && headings.some((heading) => (
            heading === normalizedPointer || heading.startsWith(normalizedPointer) || normalizedPointer.startsWith(heading)
          ));
          if (!matches) errors.push(error);
        }
      }
    }
  }
  return errors;
}

function helpClaims(root, cache) {
  const claims = [];
  for (const dir of ['rules', 'docs', 'skills']) {
    for (const rel of collectTextFiles(root, dir, cache).filter((file) => file.endsWith('.md'))) {
      cache.read(path.join(root, rel)).split(/\r?\n/).forEach((line, idx) => {
        const helpAt = line.indexOf('--help');
        if (helpAt < 0) return;
        const scripts = [...line.slice(0, helpAt).matchAll(/[A-Za-z0-9_./-]+\.js\b/g)];
        if (scripts.length === 0) return;
        const scriptRel = scripts[scripts.length - 1][0];
        if (!fs.existsSync(path.join(root, scriptRel))) return;
        claims.push({ scriptRel, message: `${rel}:${idx + 1}: doc claims '${scriptRel} --help' but it exits non-zero; add a --help that exits 0 or remove the claim` });
      });
    }
  }
  return claims;
}

function claimErrors(claims, verdicts) {
  return claims.filter(({ scriptRel }) => !verdicts.get(scriptRel)).map(({ message }) => message);
}

function checkHelpClaims(root, cache = readCache()) {
  const claims = helpClaims(root, cache);
  const verdicts = new Map();
  for (const { scriptRel } of claims) {
    if (verdicts.has(scriptRel)) continue;
    const result = spawnSync(process.execPath, [path.join(root, scriptRel), '--help'], {
      cwd: root, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    verdicts.set(scriptRel, result.status === 0);
  }
  return claimErrors(claims, verdicts);
}

function probeHelp(scriptRel, root) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [path.join(root, scriptRel), '--help'],
      { cwd: root, timeout: 15000 }, (error) => resolve(!error));
    child.stdin?.end();
  });
}

async function checkHelpClaimsAsync(root, probe = probeHelp, cache = readCache()) {
  const claims = helpClaims(root, cache);
  const scripts = [...new Set(claims.map(({ scriptRel }) => scriptRel))];
  const results = await mapWithConcurrency(scripts, 4, (script) => probe(script, root));
  const verdicts = new Map(scripts.map((script, index) => [script, results[index]]));
  return claimErrors(claims, verdicts);
}

function repoChecks(root, options, cache) {
  const linkCheck = checkGuidanceLinks(root, cache);
  const errors = [
    ...checkRootGuidance(root, options, cache),
    ...linkCheck.errors,
    ...checkNoTrackedSuperpowers(root),
    ...checkInstallerTestClassification(root),
    ...checkModelTierTable(root, cache),
    ...checkNumberedRuleReferences(root, cache),
    ...checkSectionPointers(root, cache),
  ];
  return (helpErrors) => ({
    checkedDocs: linkCheck.checkedDocs,
    errors: [...errors, ...helpErrors, ...(options.commitRange ? checkCommitRange(root, options.commitRange) : [])],
  });
}

function validateRepo(root = ROOT, options = {}) {
  const cache = readCache();
  const finish = repoChecks(root, options, cache);
  return finish(checkHelpClaims(root, cache));
}

async function validateRepoAsync(root = ROOT, options = {}) {
  const cache = readCache();
  const finish = repoChecks(root, options, cache);
  return finish(await checkHelpClaimsAsync(root, probeHelp, cache));
}

function parseArgs(argv) {
  const opts = { root: ROOT, commitRange: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && argv[i + 1]) {
      opts.root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--check-commits' && argv[i + 1]) {
      opts.commitRange = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return opts;
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await validateRepoAsync(opts.root, { commitRange: opts.commitRange });
    for (const error of result.errors) console.error(`FAIL [validate-agent-guidance]: ${error}`);
    if (result.errors.length) {
      process.exitCode = 1;
    } else {
      console.log(`PASS [validate-agent-guidance]: root symlinks/budget, ${result.checkedDocs} guidance doc link graphs, storage boundary, and installer suite classification clean`);
    }
  } catch (error) {
    console.error(`ERROR [validate-agent-guidance]: ${error.message}`);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = {
  checkHelpClaimsAsync,
  validateRepoAsync,
  MAX_ROOT_GUIDANCE_LINES,
  checkRootGuidance,
  checkGuidanceLinks,
  checkNoTrackedSuperpowers,
  checkInstallerTestClassification,
  checkModelTierTable,
  checkNumberedRuleReferences,
  checkSectionPointers,
  checkHelpClaims,
  validateCommitMessage,
  checkCommitRange,
  validateRepo,
  collectAnchors,
  githubSlug,
};
