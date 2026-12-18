#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unavailable(diagnostic) {
  return { status: 'UNAVAILABLE', diagnostic };
}

function readRequiredFile(root, relative) {
  const file = path.join(root, relative);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`${relative} is missing`);
    throw new Error(`${relative} cannot be inspected: ${error.message}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${relative} is a symlink`);
  if (!stat.isFile()) throw new Error(`${relative} is not a regular file`);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`${relative} cannot be read: ${error.message}`);
  }
}

function readOptionalFile(root, relative, skipped) {
  const file = path.join(root, relative);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    skipped.push({ file: relative, reason: `cannot be inspected: ${error.message}` });
    return null;
  }
  if (stat.isSymbolicLink()) {
    skipped.push({ file: relative, reason: 'is a symlink' });
    return null;
  }
  if (!stat.isFile()) {
    skipped.push({ file: relative, reason: 'is not a regular file' });
    return null;
  }
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    skipped.push({ file: relative, reason: `cannot be read: ${error.message}` });
    return null;
  }
}

function constraint(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { constraint: text, multi_version: text.includes('||') };
}

function constraintsMap(value) {
  return Object.fromEntries(Object.entries(value).map(([name, declared]) => [name, constraint(declared)]));
}

function hasMatrix(text) {
  return /^\s*matrix:/m.test(text);
}

function testsuiteNames(text) {
  const names = [];
  for (const match of text.matchAll(/<testsuite\b([^>]*)>/gi)) {
    const name = /\bname\s*=\s*(["'])(.*?)\1/i.exec(match[1]);
    if (name) names.push(name[2]);
  }
  return names;
}

function workflowFiles(root, skipped) {
  const relative = '.github/workflows';
  const directory = path.join(root, relative);
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    skipped.push({ file: relative, reason: `cannot be inspected: ${error.message}` });
    return [];
  }
  if (stat.isSymbolicLink()) {
    skipped.push({ file: relative, reason: 'is a symlink' });
    return [];
  }
  if (!stat.isDirectory()) {
    skipped.push({ file: relative, reason: 'is not a directory' });
    return [];
  }

  let names;
  try {
    names = fs.readdirSync(directory).sort();
  } catch (error) {
    skipped.push({ file: relative, reason: `cannot be read: ${error.message}` });
    return [];
  }

  const files = [];
  for (const name of names) {
    if (!/\.ya?ml$/i.test(name)) continue;
    const file = `${relative}/${name}`;
    const text = readOptionalFile(root, file, skipped);
    if (text !== null) files.push({ file, has_matrix: hasMatrix(text) });
  }
  return files;
}

function snapshotProject(root = process.cwd()) {
  const projectRoot = path.resolve(root);
  let composerText;
  try {
    composerText = readRequiredFile(projectRoot, 'composer.json');
  } catch (error) {
    return unavailable(error.message);
  }

  let manifest;
  try {
    manifest = JSON.parse(composerText);
  } catch (error) {
    return unavailable(`composer.json is invalid JSON: ${error.message}`);
  }
  if (!isObject(manifest)) return unavailable('composer.json must contain a JSON object');
  const requireEntries = manifest.require === undefined ? {} : manifest.require;
  if (!isObject(requireEntries)) return unavailable('composer.json require must be an object');
  const requireDevEntries = manifest['require-dev'] === undefined ? {} : manifest['require-dev'];
  if (!isObject(requireDevEntries)) return unavailable('composer.json require-dev must be an object');

  const skipped = [];
  const composer = {
    php: constraint(Object.hasOwn(requireEntries, 'php') ? requireEntries.php : ''),
    require: constraintsMap(requireEntries),
    'require-dev': constraintsMap(requireDevEntries),
  };
  const ci = workflowFiles(projectRoot, skipped);
  const gitlab = readOptionalFile(projectRoot, '.gitlab-ci.yml', skipped);
  if (gitlab !== null) ci.push({ file: '.gitlab-ci.yml', has_matrix: hasMatrix(gitlab) });
  ci.sort((left, right) => left.file.localeCompare(right.file));

  const phpunit = [];
  for (const file of ['phpunit.xml', 'phpunit.xml.dist']) {
    const text = readOptionalFile(projectRoot, file, skipped);
    if (text !== null) phpunit.push({ file, testsuites: testsuiteNames(text) });
  }

  return {
    status: 'OK',
    composer,
    ci,
    phpunit,
    applicable: [
      composer.php,
      ...Object.values(composer.require),
      ...Object.values(composer['require-dev']),
    ].some((item) => item.multi_version) || ci.some((file) => file.has_matrix),
    skipped,
  };
}

function usage() {
  return 'usage: node matrix-snapshot.js [--root <dir>]';
}

function main(argv) {
  if (argv.length === 1 && argv[0] === '--help') {
    console.log(usage());
    return;
  }
  let root = process.cwd();
  if (argv.length === 2 && argv[0] === '--root' && argv[1].length > 0) {
    root = argv[1];
  } else if (argv.length !== 0) {
    console.log(JSON.stringify(unavailable(usage())));
    process.exitCode = 2;
    return;
  }
  const result = snapshotProject(root);
  console.log(JSON.stringify(result));
  if (result.status !== 'OK') process.exitCode = 2;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { snapshotProject };
