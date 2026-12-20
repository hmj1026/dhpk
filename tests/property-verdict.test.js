'use strict';

const { test, run } = require('./_lib/tinytest');
const { check } = require('./_lib/property');
const { python } = require('./_lib/property-python');

const SHAPES = [
  (name) => `cat ${name}`,
  (name) => `cat < ${name}`,
  (name) => `grep -f ${name} needle ordinary`,
  (name) => `ssh example cat ${name}`,
];

function commandCase(int) {
  const shapeIndices = Array.from({ length: 1 + int(3) }, () => int(SHAPES.length));
  return { shapeIndices };
}

function smallerCommands(value) {
  return value.shapeIndices.length < 2 ? [] : [{ shapeIndices: value.shapeIndices.slice(0, -1) }];
}

function assertVerdicts(shapeIndices) {
  const protectedCommand = shapeIndices.map((shapeIndex) => SHAPES[shapeIndex]('.env')).join('; ');
  const ordinaryCommand = shapeIndices.map((shapeIndex) => SHAPES[shapeIndex]('ordinary')).join('; ');
  python(`
import os, tempfile
from credential_policy import analyze
protected_command = ${JSON.stringify(protectedCommand)}
ordinary_command = ${JSON.stringify(ordinaryCommand)}
with tempfile.TemporaryDirectory() as root:
    root = os.path.realpath(root)
    for filename in ('.env', 'ordinary'):
        with open(os.path.join(root, filename), 'w', encoding='utf-8') as handle:
            handle.write('synthetic')
    os.chdir(root)
    protected_result = analyze(protected_command, [], root)
    ordinary_result = analyze(ordinary_command, [], root)
    assert protected_result.kind != 'allow', (protected_command, protected_result.kind)
    assert ordinary_result.kind == 'allow', (ordinary_command, ordinary_result.kind)
`);
}

test('pinned credential command compositions reject protected paths and allow ordinary paths', () => {
  check('credential-verdict-shapes', 16, commandCase, (value) => {
    assertVerdicts(value.shapeIndices);
  }, smallerCommands);
});

run('property-verdict');
