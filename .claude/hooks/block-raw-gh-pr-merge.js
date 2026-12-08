#!/usr/bin/env node
'use strict';

// dhpk-local PreToolUse(Bash) guard. Merges to develop go through
// `node scripts/maintainer/delivery-gate.js`, which checks review-at-head
// before merging. A bare `gh pr merge` skips that check.

// Replace quoted text and heredoc bodies with `_` so prose that mentions the
// command is not matched. `$( ... )` inside double quotes still executes, so
// it stays visible.
function maskInert(command) {
  const pendingHeredocs = [];
  let i = 0;

  function skipHeredocBodies() {
    let out = '';
    while (pendingHeredocs.length > 0 && i < command.length) {
      const word = pendingHeredocs.shift();
      for (;;) {
        const nl = command.indexOf('\n', i);
        const end = nl === -1 ? command.length : nl;
        const line = command.slice(i, end);
        out += '_'.repeat(line.length) + (nl === -1 ? '' : '\n');
        i = nl === -1 ? command.length : nl + 1;
        if (line.trim() === word || i >= command.length) break;
      }
    }
    return out;
  }

  function scanDouble() {
    let out = '_';
    i += 1;
    while (i < command.length) {
      const c = command[i];
      if (c === '\\') { out += '__'; i += 2; continue; }
      if (c === '"') { out += '_'; i += 1; return out; }
      if (c === '$' && command[i + 1] === '(') {
        out += '$(';
        i += 2;
        out += scan(true);
        continue;
      }
      out += c === '\n' ? '\n' : '_';
      i += 1;
    }
    return out;
  }

  function scan(untilParen) {
    let out = '';
    let depth = 0;
    while (i < command.length) {
      const c = command[i];
      if (c === '\\') { out += command.slice(i, i + 2); i += 2; continue; }
      if (c === "'") {
        const close = command.indexOf("'", i + 1);
        const end = close === -1 ? command.length : close + 1;
        out += '_'.repeat(end - i);
        i = end;
        continue;
      }
      if (c === '"') { out += scanDouble(); continue; }
      if (c === '$' && command[i + 1] === '(') {
        out += '$(';
        i += 2;
        out += scan(true);
        continue;
      }
      if (c === '(') depth += 1;
      if (c === ')') {
        if (untilParen && depth === 0) { out += ')'; i += 1; return out; }
        depth -= 1;
      }
      if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
        const m = /^<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(command.slice(i));
        if (m) {
          pendingHeredocs.push(m[2]);
          out += m[0];
          i += m[0].length;
          continue;
        }
      }
      out += c;
      i += 1;
      if (c === '\n' && pendingHeredocs.length > 0) out += skipHeredocBodies();
    }
    return out;
  }

  return scan(false);
}

function blockedMerge(command) {
  // Match only where a command word starts: line start, after ; & | ( or a
  // backtick, or inside $( ). Shell keywords, simple wrappers, VAR=value
  // prefixes and a path-qualified gh may precede it; gh global flags may sit
  // between gh and `pr merge`.
  const re = /(?:^|[\n;&|(`]|\$\()[ \t]*(?:(?:then|do|else|elif|while|until|if|time|command|exec|nohup|!|\{|env(?:[ \t]+-\S+)*|\w+=\S*)[ \t]+)*(?:\S*\/)?gh(?:[ \t]+--?[\w-]+(?:=\S+)?(?:[ \t]+(?!pr\b)[^\s-]\S*)?)*[ \t]+pr[ \t]+merge\b/;
  return re.test(maskInert(command));
}

function main() {
  let input = '';
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    let command = '';
    try { command = JSON.parse(input).tool_input.command || ''; } catch { process.exit(0); }
    if (!blockedMerge(command)) process.exit(0);
    process.stderr.write(
      'Blocked `gh pr merge`: merges to develop go through the delivery gate, which checks review at the PR head. '
      + 'Run `node scripts/maintainer/delivery-gate.js --help` and merge with `--execute`.\n',
    );
    process.exit(2);
  });
}

if (require.main === module) main();
module.exports = { blockedMerge };
