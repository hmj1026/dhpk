#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELP = `usage: node scripts/maintainer/guard-session-diff.js --base <dir|ref> [--head <dir>] [--input <path>] [--limit <n>] [--json]

Compare Pre-Exec Guard verdicts (pre-bash-dispatch.sh or command_gate.py)
between a --base checkout/ref and a --head checkout over a command list.
Read-only; dhpk maintainers only.

Options:
  --base <dir|ref>   Base checkout directory or git ref (required)
  --head <dir>       Head checkout directory (default: current git top-level)
  --input <path>     JSONL ({"command":...}) or plain-text command file ("-" for stdin).
                     When omitted, samples Bash commands from local Claude transcripts.
  --limit <n>        Maximum sample commands per category (default: 10)
  --json             Print structured JSON report to stdout
  --help             Print this help text and exit 0

Exit codes:
  0  comparison completed
  2  usage error or checkout/input failure
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { base: null, head: null, input: null, limit: 10, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      return opts;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--base' || arg === '--head' || arg === '--input' || arg === '--limit') {
      const val = argv[i + 1];
      if (typeof val !== 'string' || val === '') {
        throw new UsageError(`missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--limit') {
        const n = Number.parseInt(val, 10);
        if (!Number.isFinite(n) || n < 0) throw new UsageError('--limit must be a non-negative integer');
        opts.limit = n;
      } else {
        opts[arg.slice(2)] = val;
      }
      continue;
    }
    throw new UsageError(`unknown argument: ${arg}`);
  }
  if (!opts.base) throw new UsageError('--base is required');
  return opts;
}

function defaultHead() {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : process.cwd();
}

function loadCommandsFromText(raw) {
  const commands = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        const obj = JSON.parse(trimmed);
        if (typeof obj.command === 'string' && obj.command.trim()) {
          commands.push(obj.command);
          continue;
        }
        if (obj.tool_input && typeof obj.tool_input.command === 'string' && obj.tool_input.command.trim()) {
          commands.push(obj.tool_input.command);
          continue;
        }
      } catch {
        // Fall through to treat as plain command text.
      }
    }
    commands.push(line);
  }
  return commands;
}

function sampleLocalClaudeCommands(limit = 200) {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return [];
  const commands = [];
  const stack = [projectsDir];
  while (stack.length > 0 && commands.length < limit) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (commands.length >= limit) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        let content;
        try {
          content = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        for (const line of content.split('\n')) {
          if (commands.length >= limit) break;
          if (!line.includes('"Bash"')) continue;
          try {
            const obj = JSON.parse(line);
            const blocks = obj?.message?.content;
            if (!Array.isArray(blocks)) continue;
            for (const b of blocks) {
              if (b?.type === 'tool_use' && b?.name === 'Bash' && typeof b?.input?.command === 'string') {
                commands.push(b.input.command);
                if (commands.length >= limit) break;
              }
            }
          } catch {
            // Ignore malformed transcript lines.
          }
        }
      }
    }
  }
  return commands;
}

function resolveCheckout(spec, headRoot, tempDirs) {
  if (fs.existsSync(spec) && fs.statSync(spec).isDirectory()) {
    return path.resolve(spec);
  }
  const verify = spawnSync('git', ['rev-parse', '--verify', `${spec}^{commit}`], { cwd: headRoot, encoding: 'utf8' });
  if (verify.status !== 0) {
    throw new UsageError(`--base "${spec}" is neither an existing directory nor a valid git ref`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-guard-diff-base-'));
  tempDirs.push(tmp);
  const wt = spawnSync('git', ['worktree', 'add', '--detach', tmp, spec], { cwd: headRoot, encoding: 'utf8' });
  if (wt.status !== 0) {
    throw new UsageError(`failed to create worktree for ${spec}: ${wt.stderr.trim()}`);
  }
  return tmp;
}

function evaluateCommand(checkoutDir, cwd, command) {
  const payload = JSON.stringify({ cwd, tool_input: { command } });
  const dispatch = path.join(checkoutDir, 'scripts', 'hooks', 'pre-bash-dispatch.sh');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: process.env.HOME || os.homedir(),
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
  };
  let res;
  if (fs.existsSync(dispatch)) {
    res = spawnSync('bash', [dispatch], { cwd, input: payload, encoding: 'utf8', env, timeout: 15000 });
  } else {
    const gate = path.join(checkoutDir, 'scripts', 'hooks', '_lib', 'command_gate.py');
    if (!fs.existsSync(gate)) {
      throw new UsageError(`no pre-bash-dispatch.sh or command_gate.py found under ${checkoutDir}`);
    }
    res = spawnSync('python3', ['-I', '-S', gate, '--mode', 'guard'], { cwd, input: payload, encoding: 'utf8', env, timeout: 15000 });
  }
  if (res.status === 0) return 'allowed';
  if (res.status === 2) return 'blocked';
  return 'error';
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  const headDir = path.resolve(opts.head || defaultHead());
  const tempDirs = [];
  const evalCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-guard-diff-cwd-'));
  tempDirs.push(evalCwd);

  try {
    const baseDir = resolveCheckout(opts.base, headDir, tempDirs);
    let commands;
    if (opts.input) {
      const raw = opts.input === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(opts.input, 'utf8');
      commands = loadCommandsFromText(raw);
    } else {
      commands = sampleLocalClaudeCommands();
    }

    const newlyBlocked = [];
    const newlyAllowed = [];
    const errors = [];
    for (const cmd of commands) {
      const baseVerdict = evaluateCommand(baseDir, evalCwd, cmd);
      const headVerdict = evaluateCommand(headDir, evalCwd, cmd);
      if (baseVerdict === 'error' || headVerdict === 'error') {
        errors.push(cmd);
      } else if (baseVerdict === 'allowed' && headVerdict === 'blocked') {
        newlyBlocked.push(cmd);
      } else if (baseVerdict === 'blocked' && headVerdict === 'allowed') {
        newlyAllowed.push(cmd);
      }
    }

    const report = {
      total: commands.length,
      newlyBlockedCount: newlyBlocked.length,
      newlyAllowedCount: newlyAllowed.length,
      errorCount: errors.length,
      newlyBlockedSamples: newlyBlocked.slice(0, opts.limit),
      newlyAllowedSamples: newlyAllowed.slice(0, opts.limit),
      errorSamples: errors.slice(0, opts.limit),
    };

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `total=${report.total} newlyBlocked=${report.newlyBlockedCount} newlyAllowed=${report.newlyAllowedCount} errors=${report.errorCount}\n`,
      );
      for (const s of report.newlyBlockedSamples) process.stdout.write(`  +BLOCK: ${s}\n`);
      for (const s of report.newlyAllowedSamples) process.stdout.write(`  +ALLOW: ${s}\n`);
      for (const s of report.errorSamples) process.stdout.write(`  ERROR: ${s}\n`);
    }
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  } finally {
    for (const dir of tempDirs) {
      if (dir.includes('dhpk-guard-diff-base-')) {
        spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: headDir, encoding: 'utf8' });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

main();
