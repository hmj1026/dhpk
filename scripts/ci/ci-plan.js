#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { createCiPlan, validateCiPlan, verifyCiResults } = require('../lib/ci-plan');

function value(args, name, required = true) {
  const index = args.indexOf(name);
  if (index < 0) { if (required) throw new Error(`${name} is required`); return null; }
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return args[index + 1];
}

function hasValidateOnlyOptions(args) {
  return args.some((arg) => arg === '--require-clean' || arg.startsWith('--require-clean='));
}

function preflightErrors(args) {
  if (args.some((arg) => arg.startsWith('--require-clean='))) {
    return ['--require-clean does not accept a value'];
  }
  if (!args.includes('--require-clean')) return [];
  const { assertCleanSourceCheckout } = require('../lib/platform-provenance');
  try { assertCleanSourceCheckout(process.cwd()); }
  catch (error) { return [error.message]; }
  return [];
}

function planInputs(argv) {
  return {
    root: process.cwd(), baseSha: value(argv, '--base-sha'), headSha: value(argv, '--head-sha'),
    checkoutSha: value(argv, '--checkout-sha'), baseRef: value(argv, '--base-ref'),
  };
}

function summaryText(plan) {
  const macos = plan.requiredJobs.includes('macos-installer') ? 'required' : 'skipped';
  return `## CI plan\n\nMode: ${plan.mode}\n\nReason: ${plan.reason}\n\nmacOS installer harness: ${macos}\n`;
}

const HELP = [
  'usage: node scripts/ci/ci-plan.js <command> [options]',
  'Decides the CI mode from the changed paths alone: light for prose-only changes, full for everything else.',
  'Commands: plan (default), validate, aggregate. plan accepts --out, --github-output (needs --out) and --summary <file>.',
  'validate accepts --require-clean. aggregate accepts optional --runner-evidence <json> to classify cancelled jobs from the Actions API.',
  "The plan's reason names the first path that forced full; the CI job summary prints it.",
  '- Each new default test file needs a duration entry in tests/_lib/test-durations.json. tests/run-all.js discovers every tests/**/*.test.js except _lib/ and on-demand/.',
  '',
].join('\n');

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const command = argv[0] || 'plan';
  if (command !== 'validate' && hasValidateOnlyOptions(argv)) {
    throw new Error('--require-clean is only supported by validate');
  }
  if (command === 'plan') {
    const outputPath = value(argv, '--out', false);
    const githubOutputPath = value(argv, '--github-output', false);
    const summaryPath = value(argv, '--summary', false);
    if (githubOutputPath && !outputPath) {
      throw new Error('--github-output requires --out so full plan data stays in a file');
    }
    const plan = createCiPlan(planInputs(argv));
    const serializedPlan = `${JSON.stringify(plan)}\n`;
    if (summaryPath) fs.appendFileSync(summaryPath, summaryText(plan));
    if (outputPath) {
      fs.writeFileSync(outputPath, serializedPlan);
      if (githubOutputPath) {
        const shards = Array.from({ length: plan.shardCount || 0 }, (_, index) => index);
        const macos = plan.requiredJobs.includes('macos-installer');
        fs.appendFileSync(githubOutputPath, [
          `mode=${plan.mode}`,
          `shards=${JSON.stringify(shards)}`,
          `macos=${macos}`,
          '',
        ].join('\n'));
      }
    } else {
      process.stdout.write(serializedPlan);
    }
    return 0;
  }
  if (command === 'validate') {
    const plan = JSON.parse(fs.readFileSync(value(argv, '--plan'), 'utf8'));
    const result = validateCiPlan(plan, planInputs(argv));
    const errors = [...result.errors, ...preflightErrors(argv)];
    if (errors.length > 0) errors.forEach((error) => process.stderr.write(`FAIL: ${error}\n`));
    else process.stdout.write('PASS: CI plan is valid\n');
    return errors.length === 0 ? 0 : 1;
  }
  if (command === 'aggregate') {
    const plan = JSON.parse(fs.readFileSync(value(argv, '--plan'), 'utf8'));
    const results = JSON.parse(fs.readFileSync(value(argv, '--results'), 'utf8'));
    const runnerEvidencePath = value(argv, '--runner-evidence', false);
    const runnerEvidence = runnerEvidencePath
      ? JSON.parse(fs.readFileSync(runnerEvidencePath, 'utf8'))
      : null;
    const result = verifyCiResults(plan, results, planInputs(argv), runnerEvidence);
    if (!result.ok) result.errors.forEach((error) => process.stderr.write(`FAIL: ${error}\n`));
    else process.stdout.write('PASS: CI plan aggregate is valid\n');
    return result.ok ? 0 : 1;
  }
  throw new Error(`unknown command: ${command}`);
}

if (require.main === module) {
  try { process.exitCode = main(); } catch (error) { process.stderr.write(`ci-plan: ${error.message}\n`); process.exitCode = 2; }
}

module.exports = { main };
