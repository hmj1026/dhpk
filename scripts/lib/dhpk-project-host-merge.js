'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PROFILE } = require('./dhpk-project-codex');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function unionArrays(existing, overlay) {
  const out = structuredClone(existing);
  for (const item of overlay) {
    if (!out.some((entry) => valueEqual(entry, item))) out.push(structuredClone(item));
  }
  return out;
}

function deepMerge(base, overlay) {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(overlay)) {
    if (Array.isArray(value) && Array.isArray(out[key])) out[key] = unionArrays(out[key], value);
    else if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = structuredClone(value);
  }
  return out;
}

function pathSegments(pathName) {
  return pathName === '' ? [] : pathName.split('.');
}

function hasOverlayPath(overlay, pathName) {
  const segments = pathSegments(pathName);
  let node = overlay;
  for (const segment of segments) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return false;
    node = node[segment];
  }
  return true;
}

function getAt(root, pathName) {
  const segments = pathSegments(pathName);
  let node = root;
  for (const segment of segments) {
    if (node === undefined || node === null) return undefined;
    node = node[segment];
  }
  return node;
}

function collectPaths(value, prefix, paths) {
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      const next = prefix ? `${prefix}.${key}` : key;
      paths.add(next);
      collectPaths(value[key], next, paths);
    }
  }
}

function collectArrayPaths(value, prefix, paths) {
  if (Array.isArray(value)) {
    if (prefix) paths.add(prefix);
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      collectArrayPaths(value[key], prefix ? `${prefix}.${key}` : key, paths);
    }
  }
}

function assertArrayElementsPreserved(beforeArr, mergedArr, overlay, pathName) {
  if (!Array.isArray(beforeArr) || !Array.isArray(mergedArr)) throw new Error('merge would drop key');
  if (!hasOverlayPath(overlay, pathName)) {
    if (!valueEqual(beforeArr, mergedArr)) throw new Error('merge would drop key');
    return;
  }
  let scan = 0;
  for (const item of beforeArr) {
    while (scan < mergedArr.length && !valueEqual(mergedArr[scan], item)) scan++;
    if (scan >= mergedArr.length) throw new Error('merge would drop key');
    scan++;
  }
}

function assertJsonPreservesKeys(before, merged, overlay) {
  const paths = new Set();
  collectPaths(before, '', paths);
  for (const pathName of paths) {
    if (hasOverlayPath(overlay, pathName)) continue;
    const beforeVal = getAt(before, pathName);
    const afterVal = getAt(merged, pathName);
    if (afterVal === undefined) throw new Error('merge would drop key');
    if (JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) throw new Error('merge would drop key');
  }
  const arrayPaths = new Set();
  collectArrayPaths(before, '', arrayPaths);
  for (const pathName of arrayPaths) {
    assertArrayElementsPreserved(getAt(before, pathName), getAt(merged, pathName), overlay, pathName);
  }
}

function mergeClaudeJson(existingText, projection) {
  let before;
  try {
    before = JSON.parse(existingText);
  } catch {
    throw new Error('cannot parse host config');
  }
  if (!isPlainObject(before)) throw new Error('cannot parse host config');
  const merged = deepMerge(before, projection);
  assertJsonPreservesKeys(before, merged, projection);
  return JSON.stringify(merged, null, 2) + '\n';
}

function containsMultilineString(text) {
  return text.includes('"""') || text.includes("'''");
}

function tableHeaderLine(profile, section) {
  if (section === 'filesystem') return `[permissions.${profile}.filesystem]`;
  return `[permissions.${profile}.filesystem.":workspace_roots"]`;
}

function managedTableKind(line, profile) {
  const trimmed = line.trim();
  if (trimmed === tableHeaderLine(profile, 'filesystem')) return 'filesystem';
  if (trimmed === tableHeaderLine(profile, 'workspace_roots')) return 'workspace_roots';
  return null;
}

function entryKey(line) {
  const match = line.match(/^\s*((?:"(?:\\.|[^"\\])*")|:minimal)\s*=/);
  return match ? match[1] : null;
}

function parseDefaultPermissionsValue(line) {
  const match = line.match(/^default_permissions\s*=\s*"([^"]*)"\s*$/);
  return match ? match[1] : null;
}

function parseTableKeys(lines, start) {
  const keys = new Map();
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*$/.test(line)) break;
    if (/^\s*\[/.test(line)) break;
    const key = entryKey(line);
    if (!key) continue;
    const match = line.match(/^\s*(?:"(?:\\.|[^"\\])*"|:minimal)\s*=\s*"([^"]*)"\s*$/);
    if (match) keys.set(key, match[1]);
  }
  return keys;
}

function splitProjectedToml(projectedText, profile) {
  const lines = projectedText.replace(/\n+$/, '').split('\n');
  const sections = { defaultLine: null, filesystem: [], workspace_roots: [] };
  let mode = null;
  for (const line of lines) {
    if (/^default_permissions\s*=/.test(line)) {
      sections.defaultLine = line;
      mode = null;
      continue;
    }
    const kind = managedTableKind(line, profile);
    if (kind) {
      mode = kind;
      continue;
    }
    if (mode === 'filesystem') sections.filesystem.push(line);
    else if (mode === 'workspace_roots') sections.workspace_roots.push(line);
  }
  return sections;
}

function mergeTableBody(existingBodyLines, projectedKeyLines) {
  const projectedKeys = new Set(projectedKeyLines.map((line) => entryKey(line)).filter(Boolean));
  const merged = [];
  for (const line of existingBodyLines) {
    const key = entryKey(line);
    if (key && projectedKeys.has(key)) continue;
    merged.push(line);
  }
  for (const line of projectedKeyLines) merged.push(line);
  return merged;
}

function firstTableIndex(lines) {
  return lines.findIndex((line) => /^\s*\[/.test(line));
}

function insertRootDefaultLine(out, defaultLine, eol) {
  const idx = firstTableIndex(out);
  if (idx === -1) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    out.push(defaultLine);
    return;
  }
  if (idx > 0 && out[idx - 1] !== '') out.splice(idx, 0, defaultLine, '');
  else out.splice(idx, 0, defaultLine);
}

function mergeCodexToml(existingText, projectedText, profile = PROFILE) {
  if (containsMultilineString(existingText)) throw new Error('host config uses multiline strings');
  const projected = splitProjectedToml(projectedText, profile);
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = existingText.endsWith('\n');
  const existingLines = existingText.split(/\r?\n/);
  if (endsWithNewline && existingLines[existingLines.length - 1] === '') existingLines.pop();

  let defaultPermissionsChange = null;

  const preservedKeys = new Map();
  for (let i = 0; i < existingLines.length; i++) {
    const kind = managedTableKind(existingLines[i], profile);
    if (!kind) continue;
    for (const [key, value] of parseTableKeys(existingLines, i)) preservedKeys.set(`${kind}:${key}`, value);
  }

  const out = [];
  const emitted = { filesystem: false, workspace_roots: false, defaultLine: false };

  for (let i = 0; i < existingLines.length; i++) {
    const line = existingLines[i];
    if (/^default_permissions\s*=/.test(line)) {
      const previous = parseDefaultPermissionsValue(line);
      const nextLine = projected.defaultLine ?? line;
      const next = projected.defaultLine ? parseDefaultPermissionsValue(projected.defaultLine) : previous;
      if (previous && next && previous !== next) defaultPermissionsChange = { from: previous, to: next };
      out.push(nextLine);
      emitted.defaultLine = true;
      continue;
    }
    const kind = managedTableKind(line, profile);
    if (kind) {
      const body = [];
      i++;
      while (i < existingLines.length) {
        if (/^default_permissions\s*=/.test(existingLines[i])) break;
        const nextKind = managedTableKind(existingLines[i], profile);
        if (nextKind) break;
        if (/^\s*\[/.test(existingLines[i])) break;
        body.push(existingLines[i]);
        i++;
      }
      i--;
      out.push(tableHeaderLine(profile, kind));
      out.push(...mergeTableBody(body, projected[kind]));
      emitted[kind] = true;
      continue;
    }
    out.push(line);
  }

  if (!emitted.defaultLine && projected.defaultLine) insertRootDefaultLine(out, projected.defaultLine, eol);

  if (!emitted.filesystem && projected.filesystem.length > 0) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    out.push(tableHeaderLine(profile, 'filesystem'));
    out.push(...projected.filesystem);
  }
  if (!emitted.workspace_roots && projected.workspace_roots.length > 0) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    out.push(tableHeaderLine(profile, 'workspace_roots'));
    out.push(...projected.workspace_roots);
  }

  let mergedBody = out.join(eol);
  if (endsWithNewline || mergedBody.length > 0) mergedBody += eol;

  const mergedLines = mergedBody.split(/\r?\n/);
  for (let i = 0; i < mergedLines.length; i++) {
    const kind = managedTableKind(mergedLines[i], profile);
    if (!kind) continue;
    const keys = parseTableKeys(mergedLines, i);
    for (const [compound, value] of preservedKeys) {
      const [table, entry] = compound.split(':');
      if (table !== kind) continue;
      if (!keys.has(entry)) throw new Error('merge would drop key');
      if (keys.get(entry) !== value) throw new Error('merge would drop key');
    }
  }

  for (let i = 0; i < existingLines.length; i++) {
    const line = existingLines[i];
    if (/^default_permissions\s*=/.test(line) || managedTableKind(line, profile)) continue;
    if (!mergedLines.includes(line)) throw new Error('merge would drop comment');
  }

  return { body: mergedBody, defaultPermissionsChange };
}

function assertRegularWritableFile(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error('host config path does not exist');
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('host config path is not a regular file');
}

function atomicWrite(filePath, content) {
  const dir = path.dirname(filePath);
  const temp = path.join(dir, `.dhpk-project-write-${process.pid}-${Date.now()}`);
  const mode = fs.statSync(filePath).mode;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode });
    fs.renameSync(temp, filePath);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

module.exports = {
  mergeClaudeJson, mergeCodexToml, assertRegularWritableFile, atomicWrite,
};