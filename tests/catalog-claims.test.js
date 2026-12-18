'use strict';

// Covers the catalog CLI's retired-surface and projection-integrity behavior
// using temporary repositories, without mutating the real source tree.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');

// Copy the input and resource subtrees required by the catalog's machine-readable
// checks. The CLI resolves its root from its own location, so the copied script
// sees this fixture as its repository.
function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-catalog-'));
  for (const rel of ['scripts', 'agents', 'modules', 'skills', 'commands', 'hooks', 'tests', 'manifests']) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(tmp, rel), { recursive: true });
  }
  return tmp;
}

function runCatalog(repo, flag) {
  const res = spawnSync('node', [path.join(repo, 'scripts', 'ci', 'catalog.js'), flag],
    { encoding: 'utf8' });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

function runCheck(repo) {
  return runCatalog(repo, '--check');
}

const repo = makeTempRepo();
process.on('exit', () => { try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* best effort */ } });

test('faithful temp copy passes --check as-is', () => {
  const { status, out } = runCheck(repo);
  assert.strictEqual(status, 0, `baseline temp copy should pass --check, got:\n${out}`);
});

test('retired Codex MCP policy rejects any frontmatter grant', () => {
  const dir = path.join(repo, 'skills', 'new-codex-mcp');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), [
    '---',
    "name: dhpk-new-codex-mcp",
    "description: 'unreviewed Codex MCP skill'",
    "allowed-tools: 'mcp__codex__codex'",
    'metadata:',
    '  dhpk-invocation-class: explicit-only',
    '---',
    'body',
  ].join('\n'));
  try {
    const result = runCheck(repo);
    assert.strictEqual(result.status, 1);
    assert.match(result.out, /MCP-backed Codex skill surface is retired: expected 0, computed 1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retired Codex MCP policy rejects an unreviewed command grant', () => {
  const commandPath = path.join(repo, 'commands', 'new-mcp.md');
  fs.mkdirSync(path.dirname(commandPath), { recursive: true });
  fs.writeFileSync(commandPath, [
    '---',
    'description: unreviewed Codex MCP command',
    "allowed-tools: 'mcp__codex__codex'",
    'metadata:',
    '  dhpk-invocation-class: explicit-only',
    '---',
    'body',
  ].join('\n'));
  try {
    const result = runCheck(repo);
    assert.strictEqual(result.status, 1);
    assert.match(result.out, /MCP-backed Codex command grants are retired: expected 0, computed 1/);
  } finally {
    fs.rmSync(path.dirname(commandPath), { recursive: true, force: true });
  }
});

test('hookEvents equals the distinct top-level event-key count of hooks/hooks.json', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const expected = Object.keys(hooksJson.hooks || {}).length;
  const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'catalog.js')], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  const m = res.stdout.match(/hooks:\s+(\d+) events/);
  assert.ok(m, `expected the printed table to report hook-event count, got:\n${res.stdout}`);
  assert.strictEqual(Number(m[1]), expected, 'printed hookEvents must equal hooks.json top-level key count');
});

test('a script without a dedicated test does not block --check', () => {
  const fixtureRel = path.join('scripts', 'zz-synthetic-unowned-script.sh');
  const fixtureFp = path.join(repo, fixtureRel);
  fs.writeFileSync(fixtureFp, '#!/usr/bin/env bash\necho fixture\n');
  try {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 0, `an unowned script must not block --check, got:\n${out}`);
  } finally {
    fs.rmSync(fixtureFp, { force: true });
  }
});

// Per-profile projection sets (#618). The manifest declares, per install profile
// and Host, the skill IDs the installers project into the Shared Project
// Projection; catalog.js --check fails when a declared set is stale.
const PROJECTION_SETS_REL = path.join('manifests', 'profile-projection-sets.json');
// Kept independent of HOST_SURFACES in the library on purpose: the test is the
// oracle for which Hosts and surfaces the manifest must cover.
const PROJECTION_HOSTS = ['codex-sync', 'cursor'];
const COMMON_PROJECTION_SKILLS = Object.freeze([
  'change-verdict',
  'code-trace',
  'create-pr',
  'diff-review',
  'doc-maintain',
  'failure-diagnose',
  'flow-drive',
  'flow-guide',
  'git-smart-commit',
  'git-worktree',
  'lesson-learn',
  'precommit',
  'proposal-analyze',
  'release-creator',
  'repo-verify',
  'tdd',
  'ui-ux-verify',
]);

function readProjectionSets(base) {
  return JSON.parse(fs.readFileSync(path.join(base, PROJECTION_SETS_REL), 'utf8'));
}

function withProjectionSets(mutate, body) {
  const fp = path.join(repo, PROJECTION_SETS_REL);
  const original = fs.readFileSync(fp, 'utf8');
  try {
    const manifest = JSON.parse(original);
    mutate(manifest);
    fs.writeFileSync(fp, `${JSON.stringify(manifest, null, 2)}\n`);
    body(fp, original);
  } finally {
    fs.writeFileSync(fp, original);
  }
}

test('every install profile declares a projection set for the cursor and codex-sync Hosts', () => {
  const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'install-profiles.json'), 'utf8')).profiles;
  const declared = readProjectionSets(ROOT).profiles;
  assert.deepStrictEqual(Object.keys(declared).sort(), Object.keys(profiles).sort());
  for (const [profileId, sets] of Object.entries(declared)) {
    assert.deepStrictEqual(Object.keys(sets).sort(), PROJECTION_HOSTS, `${profileId} must declare exactly the projection Hosts`);
    for (const host of PROJECTION_HOSTS) {
      assert.ok(Array.isArray(sets[host]), `${profileId}.${host} must be an array`);
      assert.deepStrictEqual(sets[host], sets[host].slice().sort(), `${profileId}.${host} must be sorted`);
    }
  }
});

test('the common profile projects the exact 17 core skills into Cursor and Codex-sync', () => {
  const declared = readProjectionSets(ROOT).profiles.common;
  for (const host of PROJECTION_HOSTS) {
    assert.deepStrictEqual(declared[host], COMMON_PROJECTION_SKILLS,
      `common.${host} must project the exact common skill set`);
  }

  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const skillsById = new Map(inventory.skills.map((entry) => [entry.id, entry]));
  for (const id of declared['codex-sync']) {
    assert.ok(skillsById.get(id)?.surfaces.includes('codex-sync'),
      `common.codex-sync lists '${id}' without an active codex-sync surface`);
  }
});

test('a projection set only lists skills whose inventory entry names that Host surface', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const surfaceOf = { cursor: 'cursor-sync', 'codex-sync': 'codex-sync' };
  const byId = new Map(inventory.skills.map((entry) => [entry.id, entry]));
  for (const [profileId, sets] of Object.entries(readProjectionSets(ROOT).profiles)) {
    for (const host of PROJECTION_HOSTS) {
      for (const id of sets[host]) {
        const entry = byId.get(id);
        assert.ok(entry && entry.surfaces.includes(surfaceOf[host]), `${profileId}.${host} lists '${id}' without the ${surfaceOf[host]} surface`);
      }
    }
  }
});

test('a stale projection set fails --check and names the profile and surface', () => {
  withProjectionSets((manifest) => {
    manifest.profiles.common.cursor = manifest.profiles.common.cursor.filter((id) => id !== 'code-trace');
  }, () => {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `drifted projection set must fail --check, got:\n${out}`);
    assert.match(out, /profile 'common' Host 'cursor' \(surface 'cursor-sync'\).*missing: code-trace/);
  });
});

test('an extra ID in a projection set fails --check', () => {
  withProjectionSets((manifest) => {
    manifest.profiles.common['codex-sync'] = [...manifest.profiles.common['codex-sync'], 'zz-not-a-skill'].sort();
  }, () => {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `extra projection ID must fail --check, got:\n${out}`);
    assert.match(out, /profile 'common' Host 'codex-sync' \(surface 'codex-sync'\).*unexpected: zz-not-a-skill/);
  });
});

test('a profile without a declared projection set fails --check', () => {
  withProjectionSets((manifest) => {
    delete manifest.profiles['js-only'];
  }, () => {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `missing profile must fail --check, got:\n${out}`);
    assert.match(out, /profile 'js-only' Host 'codex-sync'.*no declared projection set/);
    assert.match(out, /profile 'js-only' Host 'cursor'.*no declared projection set/);
  });
});

test('a projection set declared for an unknown profile fails --check', () => {
  withProjectionSets((manifest) => {
    manifest.profiles['zz-ghost'] = { cursor: [], 'codex-sync': [] };
  }, () => {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `unknown profile must fail --check, got:\n${out}`);
    assert.match(out, /profile 'zz-ghost' Host 'cursor'.*not generated/);
  });
});

test('an unparseable projection manifest fails --check with a descriptive error', () => {
  const fp = path.join(repo, PROJECTION_SETS_REL);
  const original = fs.readFileSync(fp, 'utf8');
  try {
    fs.writeFileSync(fp, '{ not json');
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `invalid JSON must fail --check, got:\n${out}`);
    assert.match(out, /profile-projection-sets\.json: invalid JSON/);
  } finally {
    fs.writeFileSync(fp, original);
  }
});

test('--write repairs a stale projection set and a second --write changes nothing', () => {
  withProjectionSets((manifest) => {
    manifest.profiles.common.cursor = [];
  }, (fp, original) => {
    assert.strictEqual(runCatalog(repo, '--write').status, 0);
    const repaired = fs.readFileSync(fp, 'utf8');
    assert.strictEqual(repaired, original, '--write must regenerate the declared manifest byte-for-byte');
    assert.strictEqual(runCatalog(repo, '--write').status, 0);
    assert.strictEqual(fs.readFileSync(fp, 'utf8'), repaired, 're-running --write must be a no-op');
    assert.strictEqual(runCheck(repo).status, 0);
  });
});

// skills/INDEX.md drift check (#2173). catalog.js --check verifies that index
// rows match manifests/distribution-inventory.json and point to existing
// skills/<name>/SKILL.md files without generating or modifying the index.
const SKILLS_INDEX_REL = path.join('skills', 'INDEX.md');
const INVENTORY_REL = path.join('manifests', 'distribution-inventory.json');

function withSkillsIndex(mutate, body) {
  const fp = path.join(repo, SKILLS_INDEX_REL);
  const original = fs.readFileSync(fp, 'utf8');
  try {
    fs.writeFileSync(fp, mutate(original));
    body(fp, original);
  } finally {
    fs.writeFileSync(fp, original);
  }
}

test('PASS message names skills/INDEX.md when the faithful copy passes', () => {
  const { status, out } = runCheck(repo);
  assert.strictEqual(status, 0, `expected --check to pass, got:\n${out}`);
  assert.match(out, /PASS \[catalog\]:.*skills\/INDEX\.md/);
});

test('deleting a row from skills/INDEX.md fails --check naming that skill', () => {
  withSkillsIndex(
    (text) => text.split('\n').filter((line) => !line.startsWith('| [code-trace](')).join('\n'),
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 1, `missing index row must fail --check, got:\n${out}`);
      assert.match(out, /DRIFT skills\/INDEX\.md: inventory skill code-trace \(code-trace\) has no row/);
    },
  );
});

test('changing a stable ID in skills/INDEX.md fails --check naming both IDs', () => {
  withSkillsIndex(
    (text) => text.replace(
      '| [module-design](module-design/SKILL.md) | `software-architecture` |',
      '| [module-design](module-design/SKILL.md) | `wrong-stable-id` |',
    ),
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 1, `mismatched stable ID must fail --check, got:\n${out}`);
      assert.match(out, /DRIFT skills\/INDEX\.md: row \[module-design\] lists stable ID wrong-stable-id but the inventory id is software-architecture/);
    },
  );
});

test('adding a row for a skill absent from the inventory fails --check', () => {
  withSkillsIndex(
    (text) => `${text}\n| [zz-phantom-skill](zz-phantom-skill/SKILL.md) | \`zz-phantom-skill\` | Ghost |\n`,
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 1, `unknown skill row must fail --check, got:\n${out}`);
      assert.match(out, /DRIFT skills\/INDEX\.md: row \[zz-phantom-skill\] has no inventory skill/);
    },
  );
});

test('a link target for a missing skill directory fails --check', () => {
  const skillDir = path.join(repo, 'skills', 'code-trace');
  const backupDir = path.join(repo, 'skills', '.code-trace-backup');
  fs.renameSync(skillDir, backupDir);
  try {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `missing SKILL.md target must fail --check, got:\n${out}`);
    assert.match(out, /DRIFT skills\/INDEX\.md: row \[code-trace\] links to missing file skills\/code-trace\/SKILL\.md/);
  } finally {
    fs.renameSync(backupDir, skillDir);
  }
});

test('a duplicated row in skills/INDEX.md fails --check', () => {
  withSkillsIndex(
    (text) => {
      const lines = text.split('\n');
      const idx = lines.findIndex((line) => line.startsWith('| [code-trace]('));
      assert.ok(idx >= 0, 'fixture must contain a code-trace row');
      lines.splice(idx + 1, 0, lines[idx]);
      return lines.join('\n');
    },
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 1, `duplicate index row must fail --check, got:\n${out}`);
      assert.match(out, /DRIFT skills\/INDEX\.md: row \[code-trace\] appears more than once/);
    },
  );
});

test('editing prose only in skills/INDEX.md still passes --check', () => {
  withSkillsIndex(
    (text) => text.replace(
      '| [code-trace](code-trace/SKILL.md) | `code-trace` | `explore`, `history`, `select-tool` |',
      '| [code-trace](code-trace/SKILL.md) | `code-trace` | Updated prose description only |',
    ),
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 0, `prose-only edit must pass --check, got:\n${out}`);
    },
  );
});

test('missing skills/INDEX.md fails --check with DRIFT file is missing', () => {
  const fp = path.join(repo, SKILLS_INDEX_REL);
  const original = fs.readFileSync(fp, 'utf8');
  fs.unlinkSync(fp);
  try {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `missing INDEX.md must fail --check, got:\n${out}`);
    assert.match(out, /DRIFT skills\/INDEX\.md: file is missing/);
  } finally {
    fs.writeFileSync(fp, original);
  }
});

test('skills/INDEX.md with zero parsable rows fails --check', () => {
  withSkillsIndex(
    () => '# Skills index\n\nNo table rows here.\n',
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 1, `empty index must fail --check, got:\n${out}`);
      assert.match(out, /DRIFT skills\/INDEX\.md: no skill rows found/);
    },
  );
});

test('unreadable skills/INDEX.md fails --check with its path', () => {
  const fp = path.join(repo, SKILLS_INDEX_REL);
  const original = fs.readFileSync(fp, 'utf8');
  fs.unlinkSync(fp);
  fs.mkdirSync(fp);
  try {
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `unreadable INDEX.md must fail --check, got:\n${out}`);
    assert.match(out, /DRIFT skills\/INDEX\.md: cannot read file:/);
  } finally {
    fs.rmdirSync(fp);
    fs.writeFileSync(fp, original);
  }
});

test('untrusted traversal link target in skills/INDEX.md is rejected', () => {
  withSkillsIndex(
    (text) => text.replace(
      '| [code-trace](code-trace/SKILL.md) | `code-trace` |',
      '| [code-trace](../README.md) | `code-trace` |',
    ),
    () => {
      const { status, out } = runCheck(repo);
      assert.strictEqual(status, 1, `traversal link target must fail --check, got:\n${out}`);
      assert.match(out, /DRIFT skills\/INDEX\.md: row \[code-trace\] link target is \.\.\/README\.md but must be code-trace\/SKILL\.md/);
    },
  );
});

test('non-array skills in distribution-inventory.json fails --check naming the inventory', () => {
  const fp = path.join(repo, INVENTORY_REL);
  const original = fs.readFileSync(fp, 'utf8');
  try {
    const inv = JSON.parse(original);
    inv.skills = null;
    fs.writeFileSync(fp, `${JSON.stringify(inv, null, 2)}\n`);
    const { status, out } = runCheck(repo);
    assert.strictEqual(status, 1, `non-array inventory.skills must fail --check, got:\n${out}`);
    assert.match(out, /manifests\/distribution-inventory\.json/);
  } finally {
    fs.writeFileSync(fp, original);
  }
});

run('catalog-claims');
