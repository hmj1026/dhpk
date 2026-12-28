#!/usr/bin/env node
'use strict';

// Checks a Batch Ledger before a Context Reset, and hands the checked ledger to the
// SessionStart that follows /clear. /clear keeps the Claude Code process, so CLAUDE_PID
// links the two conversations; no hook field does.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detectHost } = require('./fast-worker-selector');

const MAX_LEDGER_BYTES = 10000;
const HEADINGS = ['Tasks', 'Open decisions', 'Resume'];
const COLUMNS = ['task', 'worker', 'branch', 'worktree', 'next step'];
const LEDGER_NAME = /^batch-ledger-[A-Za-z0-9._-]+\.md$/;
const LEDGER_DIRECTORY = path.join('.claude', 'artifacts', 'checkpoints');
const MARKER_NAME = 'next-ledger.json';
const NONE = '-';

const HELP = `usage: node scripts/batch-ledger.js check <ledger>
       node scripts/batch-ledger.js claim <checkpoints directory>

check  Test that a fresh session can continue from the ledger, then print the resume prompt.
       In Claude Code it also marks the ledger, so that SessionStart names it after /clear.
claim  Used by the SessionStart hook: print the resume order for the marked ledger once.
Exit status: 0 pass, 1 the ledger fails a check, 2 invalid input.`;

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout : null;
}

function sectionsOf(text) {
  return text.split(/^## /m).slice(1).map((part) => {
    const [heading, ...body] = part.split('\n');
    return { heading: heading.trim(), body: body.join('\n').trim() };
  });
}

function cellsOf(line) {
  return line.replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/^`(.*)`$/, '$1').trim());
}

function rowsOf(body, problems) {
  const lines = body.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('|'));
  if (lines.length === 0 || cellsOf(lines[0]).join('|') !== COLUMNS.join('|')) {
    problems.push(`Tasks needs a table with the columns ${COLUMNS.join(' | ')}`);
    return [];
  }
  const rows = lines.slice(1).filter((line) => !/^[\s|:-]*$/.test(line)).map(cellsOf);
  if (rows.length === 0) problems.push('Tasks has no row: add the remaining work, or delete the file when none remains');
  return rows;
}

function branchesOf(cwd) {
  const refs = (git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']) || '').split('\n')
    .filter((ref) => ref && !/^refs\/remotes\/[^/]+\/HEAD$/.test(ref));
  return new Set(refs.flatMap((ref) => {
    const [, kind, ...name] = ref.split('/');
    return kind === 'remotes' ? [name.join('/'), name.slice(1).join('/')] : [name.join('/')];
  }).filter(Boolean)); // refs/remotes/<name> has no branch part
}

/** @param {string} cwd */
function worktreesOf(cwd) {
  const listing = git(cwd, ['worktree', 'list', '--porcelain']) || '';
  return new Map(listing.split('\n\n').filter(Boolean).map((block) => [
    (block.match(/^worktree (.*)$/m) || [])[1],
    (block.match(/^branch refs\/heads\/(.*)$/m) || [])[1],
  ]));
}

function checkRow(row, repository, problems) {
  if (row.length !== COLUMNS.length) {
    problems.push(`Tasks row "${row[0]}" needs ${COLUMNS.length} cells`);
    return;
  }
  const [task, worker, branch, worktreeCell, next] = row;
  const worktree = worktreeCell.replace(/(?<=.)\/+$/, '');
  for (const [name, value] of [['task', task], ['worker', worker], ['next step', next]]) {
    if (value === '' || (name !== 'worker' && value === NONE)) problems.push(`Tasks row "${task}" has no ${name}`);
  }
  if (branch !== NONE && !repository.branches.has(branch)) {
    problems.push(`Tasks row "${task}": branch "${branch}" does not exist; write ${NONE} when there is none`);
  }
  if (worktree === NONE) return;
  if (!repository.worktrees.has(worktree)) {
    problems.push(`Tasks row "${task}": "${worktree}" is not the absolute path of a worktree of this repository; write ${NONE} when there is none`);
  } else if (branch !== NONE && repository.worktrees.get(worktree) !== branch) {
    problems.push(`Tasks row "${task}": worktree "${worktree}" does not have branch "${branch}" checked out`);
  }
}

/** @param {string} file @returns {string[]} one line for each failed check */
function problemsOf(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const problems = [];
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_LEDGER_BYTES) {
    problems.push(`the ledger has ${bytes} bytes, the limit is ${MAX_LEDGER_BYTES}: move history to another file and name its path`);
  }
  if (/^\s*(```|~~~)/m.test(text)) problems.push('the ledger has a code fence; use plain lines');
  if (/\/tmp\/claude-/.test(text)) problems.push('the ledger names a /tmp/claude- path, which a reboot removes: move that file and name the new path');
  const sections = sectionsOf(text);
  if (sections.map(({ heading }) => heading).join('|') !== HEADINGS.join('|')) {
    problems.push(`the level-2 headings must be exactly: ${HEADINGS.join(', ')}`);
    return problems;
  }
  const [tasks, decisions, resume] = sections;
  if (decisions.body === '') problems.push('Open decisions is empty; write None. when there is none');
  if (resume.body === '') problems.push('Resume is empty; write the first step of the next session');
  const cwd = path.dirname(file);
  const repository = { branches: branchesOf(cwd), worktrees: worktreesOf(cwd) };
  for (const row of rowsOf(tasks.body, problems)) checkRow(row, repository, problems);
  return problems;
}

function dirtyWorktrees(cwd) {
  return [...worktreesOf(cwd).keys()].filter((worktree) => git(worktree, ['status', '--porcelain']));
}

const digestOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function writeMarker(marker, file, pid) {
  const temporary = `${marker}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ ledger: path.basename(file), sha256: digestOf(file), pid })}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, marker);
}

const resumeOrder = (file) => `Resume the batch from ${file}. First re-check each task's current state in the repository and issue tracker, then continue.`;

// A session of another Host that Claude Code started inherits CLAUDE_PID, so the variable alone is no proof.
const claudePid = (env) => (detectHost(env).host === 'claude-code' ? env.CLAUDE_PID : undefined);

function check(argument) {
  const file = path.resolve(argument);
  if (!LEDGER_NAME.test(path.basename(file)) || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    console.error(`not a regular file named batch-ledger-<slug>.md: ${file}`);
    return 2;
  }
  if (!path.dirname(file).endsWith(path.sep + LEDGER_DIRECTORY)) {
    console.error(`SessionStart reads ledgers only from ${LEDGER_DIRECTORY}: ${file}`);
    return 2;
  }
  const pid = claudePid(process.env);
  const marker = path.join(path.dirname(file), MARKER_NAME);
  if (pid && readMarker(marker)?.pid === pid) fs.rmSync(marker, { force: true }); // an earlier pass of this session
  const problems = problemsOf(file);
  if (problems.length > 0) {
    console.error(problems.map((problem) => `FAIL ${problem}`).join('\n'));
    return 1;
  }
  console.log('PASS the ledger has the form a fresh session needs. This does not prove that the next steps are correct or complete.');
  for (const worktree of dirtyWorktrees(path.dirname(file))) {
    console.log(`NOTE uncommitted changes in ${worktree}: make sure the ledger covers them if they are yours`);
  }
  if (pid) {
    writeMarker(marker, file, pid);
    console.log('Ask the user to type /clear and then any word: SessionStart names this ledger to the fresh session.');
  } else {
    console.log('Ask the user to copy the resume prompt, start a fresh conversation, and paste it there.');
  }
  console.log(`Resume prompt: ${resumeOrder(file)}`);
  return 0;
}

function readMarker(file) {
  try {
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
    return LEDGER_NAME.test(marker.ledger) ? marker : null;
  } catch (_) {
    return null; // absent or damaged: SessionStart lists the ledgers as usual
  }
}

function claim(directory) {
  const file = path.join(directory, MARKER_NAME);
  const marker = readMarker(file);
  if (!marker || !process.env.CLAUDE_PID || marker.pid !== process.env.CLAUDE_PID) return 0;
  fs.rmSync(file, { force: true });
  const ledger = path.join(directory, marker.ledger);
  if (!fs.existsSync(ledger)) return 0;
  const changed = digestOf(ledger) === marker.sha256 ? '' : ' The ledger changed after its check.';
  console.log(`Batch Ledger: ${ledger} is the work of the conversation the user just cleared.${changed} On the next user message, unless it asks for something else: ${resumeOrder(ledger)}`);
  return 0;
}

/** @param {string[]} argv */
function main(argv) {
  const [command, argument, ...rest] = argv;
  if (command === '--help') {
    console.log(HELP);
    return 0;
  }
  if (!argument || rest.length > 0 || !['check', 'claim'].includes(command)) {
    console.error(HELP);
    return 2;
  }
  return command === 'check' ? check(argument) : claim(argument);
}

process.exitCode = main(process.argv.slice(2));
