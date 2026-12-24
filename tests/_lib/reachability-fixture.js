'use strict';

// Shared fixtures for the reachability benchmark tests. No model, no bwrap.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const AGENTS_LINES = [
  '- Renaming a symbol: `docs/rename.md`',
  '- Delivering a branch: `node scripts/deliver.js --help`',
  '- Domain terms: `GLOSSARY.md`',
];
const KERNEL_LINES = [
  '- Stay inside user-authorized scope.',
  '- Never stash changes you did not make.',
];
const DISPATCH_LINES = [
  '[dhpk dispatch] Explore: always pass model haiku.',
  '[dhpk dispatch] Never stash changes you did not make.',
];

const AGENTS_MD = ['# fixture', '', 'Intro line.', '', '## Where to look', '', ...AGENTS_LINES, ''].join('\n');
const KERNEL_MD = ['# Kernel', '', '## Safety', '', ...KERNEL_LINES, '', '## Conditional references', '', '- `rules/other.md` pointer', ''].join('\n');
const SESSION_SH = ['#!/usr/bin/env bash', 'cat <<\'DELTA\'', ...DISPATCH_LINES, 'DELTA', 'exit 0', ''].join('\n');
const IMPLEMENTATION_DISPATCH_PATH = 'skills/flow-guide/references/implementation-dispatch.md';
const EMPTY_SECTION_PATH = 'rules/empty-section-file.md';
const IMPLEMENTATION_DISPATCH_MD = [
  '---', 'name: dispatch fixture', '---', '', '# Implementation Dispatch', '', 'Introduction stays outside every section.', '',
  '## Orchestrator posture', '', 'Canonical body for the first section.', '',
  '## Heading [literal] (v1)', '', 'Canonical body for the selected section.', '', '### Nested behavior', '', 'Nested content is part of the section.', '',
  '```md', '## Fenced heading is content', '```', '',
  '## Final behavior', '', 'Canonical body for the last section.', '',
].join('\n');
const SECTION_COVERAGE = {
  negativeControl: 'N1',
  files: {
    [IMPLEMENTATION_DISPATCH_PATH]: {
      sections: {
        'Orchestrator posture': { tasks: ['D1'], anchors: ['Canonical body for the first section.'] },
        'Heading [literal] (v1)': { tasks: ['D1'], anchors: ['Canonical body for the selected section.'] },
        'Final behavior': { untested: 'fixture section has no covering task' },
      },
    },
  },
};

function put(root, rel, body) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
}

function makeRepo({ missingSectionCopy = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-fixture-'));
  put(root, 'AGENTS.md', AGENTS_MD);
  fs.symlinkSync('AGENTS.md', path.join(root, 'CLAUDE.md'));
  put(root, 'rules/execution-policy-kernel.md', KERNEL_MD);
  put(root, 'dist/claude-marketplace/package/rules/execution-policy-kernel.md', KERNEL_MD);
  put(root, 'dist/plugin/com.cursor/rules/execution-policy-kernel.mdc', KERNEL_MD);
  put(root, 'scripts/hooks/session-start.sh', SESSION_SH);
  put(root, 'dist/claude-marketplace/package/scripts/hooks/session-start.sh', SESSION_SH);
  put(root, IMPLEMENTATION_DISPATCH_PATH, IMPLEMENTATION_DISPATCH_MD);
  put(root, EMPTY_SECTION_PATH, '# Heading-less fixture\n');
  put(root, `skills/flow-guide/references/execution-bundle/${IMPLEMENTATION_DISPATCH_PATH}`, IMPLEMENTATION_DISPATCH_MD);
  put(root, `dist/fixture/package/${IMPLEMENTATION_DISPATCH_PATH}`, IMPLEMENTATION_DISPATCH_MD);
  put(root, `dist/claude-directory/package/${IMPLEMENTATION_DISPATCH_PATH}`, IMPLEMENTATION_DISPATCH_MD.replace('Canonical body for the selected section.', 'Directory Plugin rewritten body.'));
  if (missingSectionCopy) {
    put(root, `dist/missing-heading/${IMPLEMENTATION_DISPATCH_PATH}`, IMPLEMENTATION_DISPATCH_MD.replace('## Heading [literal] (v1)', '## Different heading'));
  }
  put(root, `tests/${IMPLEMENTATION_DISPATCH_PATH}`, IMPLEMENTATION_DISPATCH_MD);
  put(root, 'tests/note.md', `${KERNEL_LINES[0]}\n`);
  put(root, 'benchmarks/reachability/answers.txt', 'leak\n');
  put(root, 'tests/reachability-graders.test.js', 'leak\n');
  put(root, 'tests/_lib/reachability-fixture.js', 'leak\n');
  put(root, 'changelog.d/feat.reachability-eval.md', 'leak\n');
  git(root, 'init', '-q', '-b', 'develop');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'fixture');
  return root;
}

function rmrf(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

const jsonl = (events) => `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;

// Claude stream-json transcript: optional Bash commands, then a final answer.
function claudeTranscript({ commands = [], answer = '', cost = 0.01, isError = false, noResult = false, subtype } = {}) {
  const events = [];
  commands.forEach((cmd, i) => {
    events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: cmd } }] } });
    events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] } });
  });
  if (!noResult) events.push({ type: 'result', result: answer, total_cost_usd: cost, duration_ms: 5, is_error: isError, ...(subtype ? { subtype } : {}) });
  return jsonl(events);
}

module.exports = {
  AGENTS_LINES, KERNEL_LINES, DISPATCH_LINES, IMPLEMENTATION_DISPATCH_PATH, IMPLEMENTATION_DISPATCH_MD, EMPTY_SECTION_PATH,
  SECTION_COVERAGE, makeRepo, rmrf, put, git, jsonl, claudeTranscript,
};
