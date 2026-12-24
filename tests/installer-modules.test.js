'use strict';

// scripts/lib/installer-modules.js resolves the static require() closure of a
// packaged runtime from its file map, and strips comments and strings for scans.

const { test, run, assert } = require('./_lib/tinytest');
const { collectFileMapClosure, codeOnly } = require('../scripts/lib/installer-modules');

function fileMap(files) {
  return new Map(Object.entries(files).map(([id, content]) => [id, { content: Buffer.from(content) }]));
}

for (const [name, source, message] of [
  ['an external package', "require('left-pad');\n", /left-pad.*only relative modules and node: built-ins/],
  ['a computed require', "const name = './x';\nrequire(name);\n", /not a string literal/],
  ['require.resolve', "require.resolve('./x');\n", /not a string literal|does not resolve/],
  ['a dynamic import', "import('./x.js');\n", /dynamic import/],
  ['a missing relative module', "require('./missing');\n", /missing.*does not resolve/],
  ['a module outside the package', "require('../../x');\n", /does not resolve inside the package/],
]) {
  test(`testClosure_${name.replace(/\W+/g, '')}_failsLoudly`, () => {
    const files = fileMap({ 'scripts/entry.js': `'use strict';\n${source}` });
    assert.throws(() => collectFileMapClosure(files, 'scripts/entry.js'), message);
  });
}

test('testClosure_resolvesRelativeSpecifiersDirectoriesJsonAndCycles', () => {
  const files = fileMap({
    'scripts/entry.js': "'use strict';\nrequire('node:fs');\nrequire('./lib/a');\nrequire('./lib/data.json');\nrequire('./lib');\n",
    'scripts/lib/a.js': "'use strict';\nrequire('./b');\n",
    'scripts/lib/b.js': "'use strict';\nrequire('./a');\n",
    'scripts/lib/data.json': '{"value": 42}\n',
    'scripts/lib/index.js': "'use strict';\n",
  });
  assert.deepStrictEqual(collectFileMapClosure(files, ['scripts/entry.js']),
    ['scripts/entry.js', 'scripts/lib/a.js', 'scripts/lib/b.js', 'scripts/lib/data.json', 'scripts/lib/index.js']);
});

test('testClosure_ignoresRequireTextInCommentsAndStrings', () => {
  const files = fileMap({
    'scripts/entry.js': "'use strict';\n// require('left-pad') in a comment\n/* require(name) */\nconst text = \"require('left-pad')\";\nvoid text;\n",
  });
  assert.deepStrictEqual(collectFileMapClosure(files, 'scripts/entry.js'), ['scripts/entry.js']);
});

test('testClosure_allowsANonLiteralRequireOnlyInANamedModule', () => {
  const files = fileMap({ 'scripts/entry.js': "const name = './x';\nrequire(name);\n" });
  assert.deepStrictEqual(collectFileMapClosure(files, 'scripts/entry.js', { allowNonLiteral: new Set(['scripts/entry.js']) }), ['scripts/entry.js']);
});

test('testCodeOnly_blanksCommentsAndStringBodiesAndKeepsOffsets', () => {
  const source = "a('x'); // y\n/* z\n */ `t` \"u\"";
  const stripped = codeOnly(source);
  assert.strictEqual(stripped.length, source.length);
  assert.strictEqual(stripped, "a(' ');     \n    \n        \" \"");
});

run('installer-modules');
