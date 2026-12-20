#!/usr/bin/env node
'use strict';

// dhpk-stage-ids: ssot-edit, delta-markers, required-artifacts, tasks-drift, slug, capability-refs
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw result.error || new Error(result.stderr.trim() || 'git failed');
  return result.stdout;
}

function entries(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

function* deltas(dir) {
  for (const entry of entries(dir)) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* deltas(file);
    else if (entry.isFile() && entry.name === 'spec.md') yield file;
  }
}

function ssotEdits(run, base) {
  if (!base) {
    return run('status', '--porcelain=v1', '-z', '--no-renames', '-uall', '--', 'openspec/specs/')
      .split('\0').filter(Boolean).map(row => row.slice(3));
  }
  const range = base + '...HEAD';
  const files = run('diff', '--name-only', '--no-renames', '-z', range, '--', 'openspec/specs/')
    .split('\0').filter(file => /^openspec\/specs\/[^/]+\//.test(file));
  if (!files.length) return [];
  // NUL separates paths. An extra NUL starts a new commit, even for multiline messages.
  const history = run('log', '--format=%x00%H%B', '--name-only', '--no-renames', '-z',
    base + '..HEAD', '--', 'openspec/specs/', 'openspec/changes/archive/', 'openspec/changes/.archive/');
  const authorized = new Set();
  const violations = new Set();
  for (const record of history.slice(1).split('\0\0')) {
    const [message, ...paths] = record.replace('\0\n', '\0').split('\0');
    const archive = /archive/i.test(message)
      && paths.some(name => /^openspec\/changes\/\.?archive\/[^/]+\//.test(name));
    for (const name of paths) (archive ? authorized : violations).add(name);
  }
  return files.filter(file => violations.has(file) || !authorized.has(file));
}

function main() {
  const { values: { root, base, help } } = parseArgs({ options: {
    root: { type: 'string' }, base: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (help) return console.log('Usage: node scripts/check-openspec-artifacts.js [--root <dir>] [--base <rev>]');
  if (root !== undefined && !fs.statSync(root).isDirectory()) throw new Error('Invalid --root');
  let cwd = path.resolve(root ?? '.');
  const run = (...args) => git(cwd, ...args);
  let unavailable;
  try {
    const top = run('rev-parse', '--show-toplevel').replace(/\n$/, '');
    if (root === undefined) cwd = top;
    else if (fs.realpathSync(cwd) !== fs.realpathSync(top)) unavailable = 'root is not the git top level';
  } catch (error) {
    unavailable = error.message;
  }
  const revision = base === undefined || unavailable ? undefined
    : run('rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim();
  const findings = [];
  function report(level, check, file, issue, fix) {
    findings.push({ level, check, file: path.relative(cwd, file), issue, fix });
  }
  const spec = path.join(cwd, 'openspec');
  const changes = path.join(spec, 'changes');
  const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  const isDir = dir => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
  const skipped = (check, reason) => report('HIGH', check, spec, 'NOT_RUN: ' + reason, 'Restore git and retry.');
  if (isDir(spec)) {
    try {
      if (unavailable) skipped('ssot-edit', unavailable);
      else for (const file of ssotEdits(run, revision)) {
        report('CRITICAL', 'ssot-edit', path.join(cwd, file), 'Direct SSOT edit.', 'Apply deltas through archive.');
      }
    } catch (error) {
      skipped('ssot-edit', error.message);
    }
    if (unavailable) skipped('tasks-drift', unavailable);
  }

  const active = isDir(changes) ? entries(changes).filter(entry =>
    entry.isDirectory() && !['archive', '.archive'].includes(entry.name)) : [];
  for (const { name: slug } of active) {
    const dir = path.join(changes, slug);
    const proposal = path.join(dir, 'proposal.md');
    const tasks = path.join(dir, 'tasks.md');
    const specs = path.join(dir, 'specs');
    const added = new Set();
    const hasSpecs = isDir(specs);
    const hasTasks = isFile(tasks);
    const hasProposal = isFile(proposal);
    if (hasSpecs) {
      for (const file of deltas(specs)) {
        const content = fs.readFileSync(file, 'utf8');
        if (/^## ADDED Requirements\s*$/m.test(content)) added.add(file);
        if (!/^## (ADDED|MODIFIED|REMOVED) Requirements\s*$/m.test(content)) {
          report('CRITICAL', 'delta-markers', file, 'Missing delta heading.', 'Declare ADDED, MODIFIED or REMOVED Requirements.');
        }
      }
    }
    for (const [file, present] of [[proposal, hasProposal], [tasks, hasTasks], [specs, hasSpecs]]) {
      if (!present) {
        report('HIGH', 'required-artifacts', file, 'Missing required artifact.', 'Create ' + path.basename(file));
      }
    }
    if (!unavailable && hasTasks && /^\s*-\s*\[ \]/m.test(fs.readFileSync(tasks, 'utf8'))) {
      try {
        const commits = run('log', '-3', '--fixed-strings', '--grep=' + slug, '--oneline')
          .trim().split('\n');
        if (commits.length >= 3) {
          report('HIGH', 'tasks-drift', tasks, 'Open tasks despite ' + commits.join(' | '),
            'Suggestion: review whether these commits closed any open tasks.');
        }
      } catch (error) {
        skipped('tasks-drift', error.message);
      }
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      report('MEDIUM', 'slug', dir, 'Non-kebab slug.', 'Use lowercase words separated by hyphens.');
    }
    if (hasProposal) {
      const refs = /^\s*(?:-\s+\*\*([^*\r\n]+)\*\*:|capability:[ \t]*(\S+))/gm;
      for (const match of fs.readFileSync(proposal, 'utf8').matchAll(refs)) {
        const id = (match[1] || match[2]).trim();
        if (!id || id === '.' || id.includes('..') || /[\\/\0]/.test(id) || path.win32.isAbsolute(id)
          || !(added.has(path.join(specs, id, 'spec.md')) || isFile(path.join(spec, 'specs', id, 'spec.md')))) {
          report('HIGH', 'capability-refs', proposal, 'Unresolved capability ' + id, 'Correct the id or add an ADDED delta.');
        }
      }
    }
  }
  if (!findings.length) return console.log('APPROVE: openspec/ shape is valid. ' + active.length + ' change(s) checked.');
  for (const { level, check, file, issue, fix } of findings) {
    console.log('[' + level + '] ' + check + '\nFile: ' + singleLine(file) + '\nIssue: ' + singleLine(issue) + '\nFix: ' + fix);
  }
  const levels = new Set(findings.map(item => item.level));
  const verdict = levels.has('CRITICAL') ? 'BLOCK' : levels.has('HIGH') ? 'WARNING' : 'APPROVE';
  console.log('Verdict: ' + verdict);
  if (verdict === 'BLOCK') process.exitCode = 1;
}

function singleLine(value) {
  return value.replace(/[\x00-\x1f\x7f]/g, ' ');
}

try {
  main();
} catch (error) {
  console.error(singleLine(error.message));
  process.exitCode = 2;
}
