'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { effectiveBrief, checkBrief, UsageError } = require('./check-agent-brief');
const { readFragments, validateFragments } = require('../lib/changelog-fragments');

function parseArgs(args) {
  const issues = new Set();
  let repo;
  let changelogFile;
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (args[i] === '--repo' && !repo && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)) {
      repo = value;
    } else if (args[i] === '--issue' && /^[1-9][0-9]*$/.test(value) && !issues.has(value)) {
      issues.add(value);
    } else if (args[i] === '--changelog-file' && changelogFile === undefined && value) {
      changelogFile = value;
    } else {
      return null;
    }
  }
  return repo && issues.size ? { repo, issues, changelogFile } : null;
}

// Returns the first problem with the fragment at filePath, or null. The path is
// only read and compared as a literal string; the shared library owns the rules.
function checkChangelogFile(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return `changelog file not found: ${filePath}`;
  }
  const name = path.basename(filePath);
  const { fragments } = readFragments(path.dirname(filePath));
  const fragment = fragments.find((frag) => frag.file === name);
  if (!fragment) return `${filePath}: not a changelog fragment (expected <category>.<slug>.md)`;
  return validateFragments([fragment]).errors[0] || null;
}

function main(args) {
  const usage = 'Usage: node scripts/maintainer/dispatch-preflight.js --repo OWNER/REPO --issue N [--issue M ...] [--changelog-file PATH]';
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const options = parseArgs(args);
  if (!options) {
    console.error(usage);
    return 2;
  }

  // Finish fetching the batch before judging any issue.
  const briefs = new Map();
  for (const issue of options.issues) {
    try {
      briefs.set(issue, effectiveBrief(options.repo, issue));
    } catch (error) {
      if (!(error instanceof UsageError)) {
        console.error(`#${issue}: ${error.message}`);
        return 3;
      }
      briefs.set(issue, error);
    }
  }

  const root = path.resolve(__dirname, '../..');
  let status = 0;
  for (const [issue, brief] of briefs) {
    const defect = brief instanceof UsageError ? brief.message : checkBrief(brief, { root })[0];
    if (defect) {
      console.log(`REFUSE #${issue}: ${defect.split(/[\r\n]/)[0]}`);
      status = 2;
    } else {
      console.log(`PASS #${issue}`);
    }
  }
  if (options.changelogFile !== undefined) {
    const problem = checkChangelogFile(options.changelogFile);
    if (problem) {
      console.log(`REFUSE changelog: ${problem}`);
      status = 2;
    } else {
      console.log('PASS changelog');
    }
  }
  return status;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
