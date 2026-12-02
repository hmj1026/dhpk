'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SUMMARY = '.coverage/coverage-summary.json';

function countLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').length - Number(text === '' || text.endsWith('\n'));
}

function main() {
  if (!fs.existsSync(SUMMARY)) {
    process.stderr.write('Missing .coverage/coverage-summary.json: run `npm run coverage` first\n');
    return 2;
  }

  const testFiles = fs.globSync('tests/**/*.js', { exclude: ['tests/fixtures'] })
    .filter((file) => fs.statSync(file).isFile())
    .sort();
  const linesByFile = Object.fromEntries(testFiles.map((file) => [file, countLines(file)]));

  const { total, ...files } = JSON.parse(fs.readFileSync(SUMMARY, 'utf8'));
  const linePctByFile = Object.fromEntries(Object.keys(files).sort()
    .filter((file) => path.relative(process.cwd(), file).startsWith(`scripts${path.sep}`))
    .map((file) => [path.relative(process.cwd(), file).split(path.sep).join('/'), files[file].lines.pct]));

  const baseline = {
    tests: {
      fileCount: testFiles.length,
      totalLines: Object.values(linesByFile).reduce((sum, lines) => sum + lines, 0),
      linesByFile,
    },
    hookTestLines: countLines('scripts/validate/test-hooks.sh'),
    scriptCoverage: { lines: total.lines, linePctByFile },
  };

  fs.mkdirSync('docs/evidence', { recursive: true });
  fs.writeFileSync('docs/evidence/test-reduction-baseline.json', `${JSON.stringify(baseline, null, 2)}\n`);
  return 0;
}

process.exitCode = main();
