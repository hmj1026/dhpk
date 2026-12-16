#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { releaseEvidence, ghAdapter } = require('../lib/ci-evidence');

const ROOT = path.join(__dirname, '..', '..');
const USAGE = `usage: node scripts/release/full-suite-evidence.js --repo <owner/name> --commit <40-hex sha> [--github-output <file>] [--summary <file>]

Decides whether the release PR's Full-Suite Evidence covers the tagged commit, in the checkout it runs from.
Exit 0 accepted, 1 rejected with one named reason (see REJECTION_REASONS in scripts/lib/ci-evidence.js), 2 usage.`;

function parseArgs(argv) {
  const known = new Set(['--repo', '--commit', '--github-output', '--summary']);
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    if (!known.has(name)) throw new Error(`unknown option: ${name}`);
    if (Object.hasOwn(options, name)) throw new Error(`duplicate option: ${name}`);
    if (typeof argv[index + 1] !== 'string' || argv[index + 1].length === 0) throw new Error(`value is required for ${name}`);
    options[name] = argv[index + 1];
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(options['--repo'] || '')) throw new Error('--repo must be owner/name');
  if (!/^[0-9a-f]{40}$/.test(options['--commit'] || '')) throw new Error('--commit must be a 40-hex commit sha');
  return { repo: options['--repo'], commit: options['--commit'], githubOutput: options['--github-output'], summary: options['--summary'] };
}

// Values from artifacts reach the log and the step summary; one printable bounded line cannot start a workflow command.
const oneLine = (value) => String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, 300);

function describe(result) {
  if (!result.accepted) {
    const reason = oneLine(result.reason);
    const detail = oneLine(result.detail);
    return {
      line: `rejected: ${reason}: ${detail}`,
      summary: `## Full-Suite Evidence\n\nNot accepted (${reason}): ${detail}. The full suite runs again in sharded jobs.\n`,
    };
  }
  const link = oneLine(`${result.run.url}/attempts/${result.run.attempt}`);
  const [tree, id, attempt, number] = [result.tree, result.run.id, result.run.attempt, result.pull.number].map(oneLine);
  return {
    line: `accepted: ${link}`,
    summary: `## Full-Suite Evidence\n\nAccepted: tree ${tree} passed the full suite in [CI run ${id}, attempt ${attempt}](${link}) for PR #${number}. The suite does not run again.\n`,
  };
}

function main(argv, { evidence = releaseEvidence, github = null, root = ROOT, out = process.stdout } = {}) {
  let options;
  try { options = parseArgs(argv); } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  const result = evidence({ repo: options.repo, commit: options.commit, root, github: github || ghAdapter() });
  const { line, summary } = describe(result);
  out.write(`${line}\n`);
  if (options.summary) fs.appendFileSync(options.summary, summary);
  if (result.accepted && options.githubOutput) fs.appendFileSync(options.githubOutput, 'accepted=true\n');
  return result.accepted ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
