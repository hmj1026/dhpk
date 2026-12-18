'use strict';

const { spawnSync } = require('node:child_process');

function shouldPrintGitignoreSuggestion(projectRoot, lines, { timeoutMs = 5000, env = process.env } = {}) {
  if (!projectRoot || !Array.isArray(lines) || lines.length === 0) return false;
  const check = spawnSync('git', ['check-ignore', '--verbose', '--non-matching', '--stdin'], {
    cwd: projectRoot,
    input: `${lines.join('\n')}\n`,
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
  });
  if (check.error || (check.status !== 0 && check.status !== 1)) return true;
  return String(check.stdout || '').split(/\r?\n/).some((line) => line.startsWith('::\t'));
}

function formatGitignoreSuggestion(projectRoot, lines, options) {
  if (!shouldPrintGitignoreSuggestion(projectRoot, lines, options)) return '';
  return `Suggested .gitignore lines (not written):\n${lines.map((line) => `  ${line}\n`).join('')}`;
}

module.exports = { shouldPrintGitignoreSuggestion, formatGitignoreSuggestion };
