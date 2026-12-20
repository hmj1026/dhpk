'use strict';

const { test, run } = require('./_lib/tinytest');
const { check } = require('./_lib/property');
const { python } = require('./_lib/property-python');

const BASENAMES = ['.env', 'my.cnf', 'debian.cnf', 'private.pem', 'id_rsa', 'credentials.json'];
const PREFIXES = ['./', '//', 'dir/../'];

function pathCase(int) {
  const basename = BASENAMES[int(BASENAMES.length)];
  const prefixCount = int(7);
  const prefixes = Array.from({ length: prefixCount }, () => PREFIXES[int(PREFIXES.length)]);
  return { basename, prefixes };
}

function smallerPaths(value) {
  return value.prefixes.length === 0 ? [] : [{ ...value, prefixes: value.prefixes.slice(0, -1) }];
}

test('protected basenames stay matched after pinned path normalization segments', () => {
  check('protected-path-normalization', 16, pathCase, (value) => {
    const candidate = `${value.prefixes.join('')}${value.basename}`;
    python(`
from credential_policy import DEFAULTS, match_path, protected
import os, tempfile
candidate = ${JSON.stringify(candidate)}
basename = ${JSON.stringify(value.basename)}
assert match_path(candidate, basename), (candidate, basename)
with tempfile.TemporaryDirectory() as root:
    assert protected(candidate, DEFAULTS, os.path.realpath(root)), candidate
`);
  }, smallerPaths);
});

run('property-path');
