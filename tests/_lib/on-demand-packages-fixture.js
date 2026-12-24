'use strict';

// The Cursor and AGY packages are never committed or released, so tests that
// need one write the output of its compile function into a scratch directory.
// The tracked packages are built once per process from the real sources.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { compileCursorPackage } = require('../../scripts/lib/cursor-plugin-package');
const { compileAgyPluginPackage } = require('../../scripts/lib/agy-plugin-package');
const { sha256Hex } = require('../../scripts/lib/content-fingerprint');

const ROOT = path.join(__dirname, '..', '..');
const PACKAGE_NAMES = Object.freeze({
  'cursor-plugin': 'dhpk-cursor',
  'agy-plugin': 'dhpk-agy',
});
const built = new Map();
let scratch = null;

function readJson(...segments) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, ...segments), 'utf8'));
}

// The compilers resolve the source commit in the checkout, so use its HEAD.
function sourceCommit() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
}

function scratchRoot() {
  if (scratch) return scratch;
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-on-demand-fixture-')));
  process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
  return scratch;
}

// Stages the outputs beside outDir, so a package the compiler's own validator
// refuses never reaches it.
function writeValidated(outDir, outputs, validate) {
  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(outDir), '.stage-'));
  try {
    fs.chmodSync(stage, 0o755);
    for (const output of outputs) {
      const file = path.join(stage, ...output.destination.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, output.content);
      fs.chmodSync(file, output.mode || 0o644);
    }
    validate(stage);
    fs.cpSync(stage, outDir, { recursive: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// Writes the compiled Cursor package to options.outDir.
function writeCursorPackage(options) {
  const projection = compileCursorPackage(options);
  const outDir = path.resolve(options.outDir);
  const rendered = projection.adapter.render();
  writeValidated(outDir, rendered.outputs, (stageRoot) => projection.adapter.validate(rendered, { session: { stageRoot } }));
  return { ...projection, manifestPath: path.join(outDir, '.cursor-plugin', 'plugin.json') };
}

// The same for AGY, whose receipts are rendered from the digests of the files.
function writeAgyPackage(options) {
  const projection = compileAgyPluginPackage(options);
  const { plan, adapter, destination, manifest, selected, files, state } = projection;
  const rendered = adapter.render();
  const contents = new Map(rendered.outputs.map((output) => [output.destination, output.content]));
  const derived = adapter.renderDerived(plan, {
    session: { fingerprintOf: (file) => sha256Hex(contents.get(file)) },
  });
  writeValidated(destination, [...rendered.outputs, ...derived.outputs],
    (stageRoot) => adapter.validate(rendered, { session: { stageRoot } }));
  return { packageRoot: destination, manifest, selected, files, fingerprints: state.fingerprints, receipt: state.receipt };
}

function buildInto(surface, outDir) {
  const inventory = readJson('manifests', 'distribution-inventory.json');
  const version = readJson('.claude-plugin', 'plugin.json').version;
  const common = { inventory, root: ROOT, outDir, version, sourceCommit: sourceCommit() };
  if (surface === 'cursor-plugin') writeCursorPackage(common);
  else if (surface === 'agy-plugin') writeAgyPackage({ ...common, sourceVersion: version });
  else throw new Error(`'${surface}' is not a host package surface`);
  return outDir;
}

// Path of a freshly built package, cached for the life of the process.
function builtPackage(surface) {
  if (!built.has(surface)) {
    built.set(surface, buildInto(surface, path.join(scratchRoot(), PACKAGE_NAMES[surface])));
  }
  return built.get(surface);
}

module.exports = { builtPackage, writeAgyPackage, writeCursorPackage };
