'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PROFILE } = require('./dhpk-project-codex');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, overlay) {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(overlay)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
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
      const next = prefix ? prefix + '.' + key : key;
      paths.add(next);
      collectPaths(value[key], next, paths);
    }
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

function mergeCodexToml(existingText, projectedText, profile = PROFILE) {
  const projected = splitProjectedToml(projectedText, profile);
  const endsWithNewline = existingText.endsWith('\n');
  const existingLines = existingText.split('\n');
  if (endsWithNewline && existingLines[existingLines.length - 1] === '') existingLines.pop();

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
      out.push(projected.defaultLine ?? line);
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

  if (!emitted.defaultLine && projected.defaultLine) {
    if (out.length > 0) out.push('');
    out.push(projected.defaultLine);
  }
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

  let mergedBody = out.join('\n');
  if (endsWithNewline || mergedBody.length > 0) mergedBody += '\n';

  const mergedLines = mergedBody.split('\n');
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
    if (!mergedBody.split('\n').includes(line)) throw new Error('merge would drop comment');
  }

  return mergedBody;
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
  fs.writeFileSync(temp, content, { encoding: 'utf8', mode });
  fs.renameSync(temp, filePath);
}

module.exports = {
  mergeClaudeJson, mergeCodexToml, assertRegularWritableFile, atomicWrite,
};