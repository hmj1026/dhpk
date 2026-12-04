#!/usr/bin/env node
'use strict';

// Mechanical CI guardrails for repository agent-facing guidance, replacing
// prose rules from AGENTS.md, CODING_STANDARDS.md, writing-for-agents.md,
// openspec-authoring.md, docs/README.md, and docs/testing-governance.md.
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
//   5. Optional --check-commits <range> rejects author/tool/agent/model
//      attribution trailers or lines in commit messages.
//
// Usage:
//   node scripts/ci/validate-agent-guidance.js [--root <dir>] [--check-commits <range>]

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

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

function checkRootGuidance(root, { maxRootLines = MAX_ROOT_GUIDANCE_LINES } = {}) {
  const errors = [];
  const agentsPath = path.join(root, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) {
    errors.push('AGENTS.md: root guidance entrypoint is missing');
    return errors;
  }
  const content = fs.readFileSync(agentsPath, 'utf8');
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

function collectGuidanceDocs(root) {
  const rels = [];
  for (const file of ['AGENTS.md', 'CODING_STANDARDS.md', 'docs/README.md', 'codex/guidance.md', 'cursor/guidance.md']) {
    if (fs.existsSync(path.join(root, file))) rels.push(file);
  }
  for (const dir of ['docs/agent-guidance', 'docs/agents', 'docs/contracts', 'rules']) {
    const absDir = path.join(root, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        rels.push(`${dir}/${entry.name}`);
      }
    }
  }
  return rels.sort();
}

function checkGuidanceLinks(root) {
  const errors = [];
  const anchorCache = new Map();
  const docs = collectGuidanceDocs(root);

  const getAnchors = (absPath) => {
    if (!anchorCache.has(absPath)) {
      anchorCache.set(absPath, collectAnchors(fs.readFileSync(absPath, 'utf8')));
    }
    return anchorCache.get(absPath);
  };

  for (const relFile of docs) {
    const absFile = path.join(root, relFile);
    const cleaned = stripFencedCodeAndInlineCode(fs.readFileSync(absFile, 'utf8'));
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

function validateRepo(root = ROOT, options = {}) {
  const linkCheck = checkGuidanceLinks(root);
  const errors = [
    ...checkRootGuidance(root, options),
    ...linkCheck.errors,
    ...checkNoTrackedSuperpowers(root),
    ...checkInstallerTestClassification(root),
  ];
  if (options.commitRange) {
    errors.push(...checkCommitRange(root, options.commitRange));
  }
  return { checkedDocs: linkCheck.checkedDocs, errors };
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

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = validateRepo(opts.root, { commitRange: opts.commitRange });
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

module.exports = {
  MAX_ROOT_GUIDANCE_LINES,
  checkRootGuidance,
  checkGuidanceLinks,
  checkNoTrackedSuperpowers,
  checkInstallerTestClassification,
  validateCommitMessage,
  checkCommitRange,
  validateRepo,
  collectAnchors,
  githubSlug,
};
