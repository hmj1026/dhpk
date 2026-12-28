'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, execFileSync } = require('node:child_process');

// --- laravel guidance ---

const ROOT = path.join(__dirname, '..');

function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

test('Laravel 5.4 resource filters use the options array and Input remains', () => {
  const guide = read('skills/laravel/references/5-4.md');
  assert.match(guide, /Route::resource\('photos', 'PhotoController', \['only' => \['index'\]\]\)/);
  assert.match(guide, /Route::resource\('photos', 'PhotoController', \['except' => \['destroy'\]\]\)/);
  assert.ok(!guide.includes('->only('));
  assert.ok(!guide.includes('->except('));
  assert.match(guide, /5\.4\.36/);
  assert.match(guide, /returns void/);
  assert.ok(!guide.includes('The `Input` facade was removed'));
  assert.match(guide, /6\.0/);
  assert.match(guide, /v5\.4\.36 `Illuminate\\Support\\Facades\\Input` exists/);
  assert.match(guide, /PHP was not executed/);
});

test('Laravel 8.37 anonymous migrations are not described as a 9-only feature', () => {
  const guide = read('skills/laravel/references/8.md');
  const module = read('modules/laravel-8/module.yaml');
  const nine = read('skills/laravel/references/9.md');
  const nineModule = read('modules/laravel-9/module.yaml');
  assert.ok(!guide.includes('No anonymous migrations'));
  assert.ok(!guide.includes('added in 9'));
  assert.match(guide, /8\.37\.0/);
  assert.match(module, /8\.37/);
  assert.ok(!nine.includes('pre-9.0 migrations were named classes'));
  assert.match(nine, /8\.37\.0/);
  assert.match(nineModule, /8\.37/);
});

test('Laravel 9.18 invokable rules stay distinct from Laravel 10 ValidationRule', () => {
  const nine = read('skills/laravel/references/9.md');
  const nineModule = read('modules/laravel-9/module.yaml');
  const ten = read('skills/laravel/references/10.md');
  const tenModule = read('modules/laravel-10/module.yaml');
  assert.ok(!nine.includes('No invokable validation rules'));
  assert.match(nine, /9\.18\.0/);
  assert.match(nine, /InvokableRule/);
  assert.match(nine, /__invoke/);
  assert.match(nine, /ValidationRule::validate/);
  assert.match(nineModule, /9\.18/);
  assert.ok(!ten.includes('safer argument-array form by default'));
  assert.match(ten, /fromShellCommandline/);
  assert.match(ten, /Process::run\(\['ls', '-la'\]\)/);
  assert.match(tenModule, /ValidationRule::validate/);
  assert.match(tenModule, /9\.18/);
});

// --- nextjs guidance ---

const GUIDE = 'skills/nextjs/references/15.5.md';
const NEEDLES = [
  'ends at v15.5.19',
  '止於 v15.5.19',
  'end-of-life at v15.5.19',
  '15.x line ends at',
  '15.x ends at v15.5.19',
];
const SKIP_DIRS = new Set(['.git', 'node_modules']);

function write(root, relative, contents) {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
}

function recursiveFiles(root, dir = root, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      recursiveFiles(root, full, files);
      continue;
    }
    if (entry.isFile()) files.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return files;
}

function trackedFiles(root) {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) return null;
  return result.stdout.toString('utf8').split('\0').filter(Boolean);
}

function forbiddenClaims(root, hits) {
  const files = trackedFiles(root) ?? recursiveFiles(root);
  for (const relative of files) {
    if (relative === 'tests/nextjs-guidance.test.js') continue;
    const full = path.join(root, relative);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const bytes = fs.readFileSync(full);
    if (bytes.includes(0)) continue;
    const text = bytes.toString('utf8').replace(/\*\*/g, '').replace(/\s+/g, ' ');
    for (const needle of NEEDLES) {
      if (text.includes(needle)) hits.push(`${relative}: ${needle}`);
    }
  }
}

test('claim scan includes tracked active files and ignores local backups and archives', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nextjs-guidance-tracked-'));
  try {
    const initialized = spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(initialized.status, 0, initialized.stderr);
    write(root, '.gitignore', [
      '.claude/artifacts/',
      '.codex/.dhpk-backups/',
      '.cursor/.dhpk-backups/',
      'openspec/changes/',
      '',
    ].join('\n'));
    write(root, 'README.md', 'Next.js ends at v15.5.19\n');
    write(root, '.claude/settings.json', '{"claim":"Next.js ends at v15.5.19"}\n');

    const localArtifacts = [
      '.claude/artifacts/release-backup/README.md',
      '.codex/.dhpk-backups/README.md',
      '.cursor/.dhpk-backups/README.md',
      'openspec/changes/archive/old-claim.md',
    ];
    for (const relative of localArtifacts) {
      write(root, relative, 'Next.js ends at v15.5.19\n');
      const ignored = spawnSync('git', ['check-ignore', '--quiet', relative], { cwd: root });
      assert.strictEqual(ignored.status, 0, `${relative} should be ignored in the fixture`);
    }

    const added = spawnSync('git', ['add', '-f', 'README.md', '.claude/settings.json'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.strictEqual(added.status, 0, added.stderr);

    const hits = [];
    forbiddenClaims(root, hits);
    assert.deepStrictEqual(hits.sort(), [
      '.claude/settings.json: ends at v15.5.19',
      'README.md: ends at v15.5.19',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claim scan keeps its recursive fallback outside a Git checkout', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nextjs-guidance-no-git-'));
  try {
    write(root, 'README.md', 'Next.js ends at v15.5.19\n');
    const hits = [];
    forbiddenClaims(root, hits);
    assert.deepStrictEqual(hits, ['README.md: ends at v15.5.19']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Next.js 15.5 is not described as ending at v15.5.19', () => {
  const hits = [];
  forbiddenClaims(ROOT, hits);
  assert.deepStrictEqual(hits, []);

  const guide = read(GUIDE);
  assert.match(guide, /no `nextjs-15\.6` module/);
  assert.match(guide, /2026-10-21/);
  assert.match(guide, /https:\/\/nextjs\.org\/support-policy/);
  assert.match(guide, /Maintenance LTS/);
  assert.match(guide, /two years following the initial release/);
  assert.match(guide, /Re-check the page before treating that status as current\./);
  assert.match(guide, /v15\.5\.20/);
  assert.match(guide, /v15\.5\.21/);
  assert.match(guide, /security fixes/);
  assert.match(guide, /not a minimum patched version/);
  assert.match(guide, /v15\.5\.28/);
  assert.match(guide, /not a final 15\.x patch/);
  assert.match(guide, /v15\.5\.19 is not the last 15\.x patch/);
  const plain = guide.replace(/\*\*/g, '').replace(/\s+/g, ' ');
  assert.ok(!/ends at v15\.5\.\d+/.test(plain));
  assert.ok(!/end-of-life at v15\.5\.\d+/.test(plain));
  assert.ok(!fs.existsSync(path.join(ROOT, 'modules', 'nextjs-15.6')));

  for (const relative of [
    'modules/nextjs-15.5/module.yaml',
    'README.md',
    'manifests/module-catalog.json',
    'skills/harness-setup/data/module-catalog.json',
    'codex/supporting/manifests/module-catalog.json',
  ]) {
    assert.match(read(relative), /after v15\.5\.19/, relative);
  }
  assert.match(read('README.zh-TW.md'), /v15\.5\.19 之後/);
});

// --- phpunit guidance ---

const SCHEMA = path.join(ROOT, 'tests', 'fixtures', 'phpunit-11.5', 'phpunit.xsd');
const VALID_CACHE_XML = '<phpunit cacheDirectory=".phpunit.cache"><source/></phpunit>';
const INVALID_CACHE_XML = '<phpunit><source cacheResultFile=".phpunit.result.cache"/></phpunit>';

function namedBlocks(xsd, kind) {
  const blocks = new Map();
  const open = new RegExp(`<xs:${kind}\\b([^>]*)>`, 'g');
  let match;
  while ((match = open.exec(xsd))) {
    const name = /name="([^"]+)"/.exec(match[1]);
    const token = new RegExp(`</?xs:${kind}\\b[^>]*>`, 'g');
    token.lastIndex = open.lastIndex;
    let depth = 1;
    let end = -1;
    let close;
    while ((close = token.exec(xsd))) {
      depth += close[0].startsWith('</') ? -1 : 1;
      if (depth === 0) {
        end = close.index;
        break;
      }
    }
    if (name && end >= 0) blocks.set(name[1], xsd.slice(open.lastIndex, end));
    if (end >= 0) open.lastIndex = end;
  }
  return blocks;
}

function attributeNames(block) {
  return [...String(block || '').matchAll(/<xs:attribute name="([^"]+)"/g)].map((match) => match[1]);
}

function attributeGroupRefs(block) {
  return [...String(block || '').matchAll(/<xs:attributeGroup ref="([^"]+)"/g)].map((match) => match[1]);
}

function attributesForType(complexTypes, attributeGroups, typeName, seen = new Set()) {
  if (seen.has(typeName)) return new Set();
  seen.add(typeName);
  const block = complexTypes.get(typeName);
  if (!block) throw new Error(`PHPUnit schema is missing complexType ${typeName}`);
  const names = new Set(attributeNames(block));
  const visitGroup = (groupName, groupSeen) => {
    if (groupSeen.has(groupName)) return;
    groupSeen.add(groupName);
    const group = attributeGroups.get(groupName);
    if (!group) throw new Error(`PHPUnit schema is missing attributeGroup ${groupName}`);
    for (const name of attributeNames(group)) names.add(name);
    for (const nested of attributeGroupRefs(group)) visitGroup(nested, groupSeen);
  };
  for (const groupName of attributeGroupRefs(block)) visitGroup(groupName, new Set());
  return names;
}

function elementTypes(xsd) {
  const types = new Map();
  for (const match of xsd.matchAll(/<xs:element name="([^"]+)" type="([^"]+)"/g)) {
    types.set(match[1], match[2]);
  }
  return types;
}

function xmlElements(xml) {
  const elements = [];
  for (const match of xml.matchAll(/<([A-Za-z_][\w:.-]*)([^>]*)\/?>/g)) {
    const attributes = [...match[2].matchAll(/([A-Za-z_][\w:.-]*)="[^"]*"/g)].map((attr) => attr[1]);
    elements.push({ name: match[1], attributes });
  }
  return elements;
}

// CI images do not ship xmllint. The committed 11.5 phpunit.xsd is still the
// authority: declared attributes come from its complexTypes and attributeGroups.
// When xmllint exists, the same documents are also checked with that validator.
function schemaAttributeErrors(xsd, xml) {
  assert.ok(!xsd.includes('cacheResultFile'), 'PHPUnit 11.5 schema must not declare cacheResultFile');
  const complexTypes = namedBlocks(xsd, 'complexType');
  const attributeGroups = namedBlocks(xsd, 'attributeGroup');
  const types = elementTypes(xsd);
  const errors = [];
  for (const element of xmlElements(xml)) {
    const typeName = types.get(element.name);
    if (!typeName) {
      errors.push(`element '${element.name}' is not declared`);
      continue;
    }
    const allowed = attributesForType(complexTypes, attributeGroups, typeName);
    for (const attribute of element.attributes) {
      if (!allowed.has(attribute)) {
        errors.push(`Element '${element.name}', attribute '${attribute}': The attribute '${attribute}' is not allowed.`);
      }
    }
  }
  return errors;
}

function xmllintErrors(xml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-phpunit-xsd-'));
  const file = path.join(dir, 'phpunit.xml');
  try {
    fs.writeFileSync(file, xml);
    execFileSync('xmllint', ['--noout', '--schema', SCHEMA, file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return [];
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return [String(error.stderr || error.message)];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('PHPUnit 11.5 schema accepts root cacheDirectory and rejects source cacheResultFile', () => {
  const xsd = fs.readFileSync(SCHEMA, 'utf8');
  assert.deepStrictEqual(schemaAttributeErrors(xsd, VALID_CACHE_XML), []);
  const rejected = schemaAttributeErrors(xsd, INVALID_CACHE_XML);
  assert.ok(rejected.some((error) => /attribute 'cacheResultFile' is not allowed/.test(error)), rejected.join('\n'));
  const validLint = xmllintErrors(VALID_CACHE_XML);
  const invalidLint = xmllintErrors(INVALID_CACHE_XML);
  if (validLint !== null) {
    assert.deepStrictEqual(validLint, []);
    assert.ok(invalidLint.some((error) => /attribute 'cacheResultFile' is not allowed/.test(error)), invalidLint.join('\n'));
  }
});

test('PHPUnit 10 guidance separates issues from exceptions and targets the event system', () => {
  const guide = read('skills/phpunit/references/10.md');
  const module = read('modules/phpunit-10/module.yaml');
  assert.ok(!guide.includes('always true'));
  assert.ok(!guide.includes('is the hooks API'));
  assert.ok(!guide.includes('port to the hooks API'));
  assert.match(guide, /failOnDeprecation/);
  assert.match(guide, /failOnNotice/);
  assert.match(guide, /failOnWarning/);
  assert.match(guide, /displayDetailsOnTestsThatTriggerDeprecations/);
  assert.match(guide, /displayDetailsOnTestsThatTriggerNotices/);
  assert.match(guide, /displayDetailsOnTestsThatTriggerWarnings/);
  assert.match(guide, /PHPUnit\\Runner\\Extension\\Extension/);
  assert.ok(!module.includes('hooks API'));
  assert.match(module, /event system/);
});

test('PHPUnit 11 guidance keeps the property assertion and cache boundaries on the right version', () => {
  const guide = read('skills/phpunit/references/11.md');
  const module = read('modules/phpunit-11/module.yaml');
  assert.ok(guide.includes(VALID_CACHE_XML));
  assert.ok(guide.includes(INVALID_CACHE_XML));
  assert.ok(!guide.includes('attribute moved to `<source>`'));
  assert.ok(!guide.includes('11 (only path)'));
  assert.ok(!guide.includes('worked but already misnamed'));
  assert.match(guide, /absent from the 10\.0\.0 and 10\.5/);
  assert.match(guide, /exists in PHPUnit 10\.5/);
  assert.match(guide, /not in the 10\.0\.0 tag/);
  assert.ok(!module.includes('assertObjectHasAttribute renamed to assertObjectHasProperty'));
  assert.match(module, /10\.0\.0/);
  assert.match(module, /10\.5/);
});

// --- pytest marker guidance ---

const MARKER_GUIDANCE_GUIDE = path.join(ROOT, 'skills', 'python', 'references', 'testing.md');
const PARSER = path.join(ROOT, 'tests', 'fixtures', 'pytest-8.3.5', 'expression.py');

function verificationSection(guide) {
  const start = guide.indexOf('## Verification');
  assert.ok(start >= 0, 'testing.md is missing the Verification section');
  return guide.slice(start);
}

test('offline pytest selection uses an exact shared live marker', () => {
  const guide = fs.readFileSync(MARKER_GUIDANCE_GUIDE, 'utf8');
  const verification = verificationSection(guide);
  assert.match(verification, /pytest -m "not live"/);
  assert.ok(!verification.includes('live_*'));
  assert.ok(!verification.includes('not live_fubon'));
  assert.match(guide, /@pytest\.mark\.live` and `@pytest\.mark\.live_fubon/);
  assert.match(guide, /not a glob/);
  assert.match(guide, /marked only `live_fubon`/);

  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("pytest_expression", ${JSON.stringify(PARSER)})
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
try:
    mod.Expression.compile("not live_*")
    bad = None
except mod.ParseError as exc:
    bad = str(exc)
expr = mod.Expression.compile("not live")
cases = [
    {"name": "offline", "markers": [], "want": True},
    {"name": "fubon", "markers": ["live", "live_fubon"], "want": False},
    {"name": "external", "markers": ["live", "live_external"], "want": False},
    {"name": "specific-only", "markers": ["live_fubon"], "want": True},
]
for case in cases:
    got = expr.evaluate(lambda name, markers=set(case["markers"]): name in markers)
    case["got"] = got
print(json.dumps({"bad": bad, "cases": cases}))
`;
  const raw = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
  const result = JSON.parse(raw);
  assert.match(result.bad, /unexpected character "\*"/);
  const selected = result.cases.filter((item) => item.got);
  assert.ok(selected.some((item) => item.name === 'offline'));
  for (const item of result.cases) {
    assert.strictEqual(item.got, item.want, `${item.name}: got ${item.got}`);
  }
  assert.ok(result.cases.filter((item) => item.markers.includes('live')).every((item) => item.got === false));
});

run('stack-guidance');
