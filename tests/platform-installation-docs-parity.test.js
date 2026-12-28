'use strict';

// Documentation parity and lifecycle-contract alignment test (#1589).
// Verifies that English and Traditional Chinese installation & migration guides,
// plus harness-setup references, stay synchronized and accurately reflect the
// Spec #1580 contracts (ADR-0038, ADR-0042, #1582-#1588).

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { readEvidence, validateEvidence } = require('../scripts/maintainer/native-route/evidence');
const { LAST_UNINSTALL_RELEASE, ROUTES, retiredRoute } = require('../scripts/lib/retired-install-routes');
const { HOST_IDS, NATIVE_HOSTS, PACKAGE } = require('../scripts/lib/native-hosts');

const ROOT = path.resolve(__dirname, '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function readDoc(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function extractAnchorIds(markdown) {
  const ids = new Set();
  for (const match of markdown.matchAll(/<a\s+id=["']([^"']+)["']\s*><\/a>/gi)) {
    ids.add(match[1]);
  }
  return ids;
}

function sectionBody(markdown, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sectionRe = new RegExp(`^##\\s+${escaped}\\s*$`, 'm');
  const start = sectionRe.exec(markdown);
  if (!start) return '';
  const rest = markdown.slice(start.index + start[0].length);
  const nextHeading = /^##\s+/m.exec(rest);
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

function extractMatrixRows(markdown, heading) {
  const section = sectionBody(markdown, heading);
  if (!section) return [];
  const lines = section.split(/\r?\n/);
  const rows = [];
  let inTable = false;
  for (const line of lines) {
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    if (/^\|[\s-:|]+\|$/.test(line)) continue;
    rows.push(line);
  }
  // Exclude header row
  return rows.length > 0 ? rows.slice(1) : [];
}

function assertLocalLinksResolve(relPath, markdown) {
  const dir = path.dirname(path.join(ROOT, relPath));
  const stripped = markdown.replace(/```[\s\S]*?```/g, '');
  const broken = [];
  for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    const rawTarget = match[1];
    if (/^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const [filePart, anchorPart] = rawTarget.split('#');
    if (!filePart) continue;
    const resolved = path.resolve(dir, filePart);
    if (!fs.existsSync(resolved)) {
      broken.push(`${rawTarget} -> missing ${path.relative(ROOT, resolved)}`);
      continue;
    }
    if (anchorPart && resolved.endsWith('.md')) {
      const targetText = fs.readFileSync(resolved, 'utf8');
      const ids = extractAnchorIds(targetText);
      const headingSlugs = new Set(
        [...targetText.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) =>
          m[1]
            .trim()
            .toLowerCase()
            .replace(/[`*_~]/g, '')
            .replace(/[^\p{L}\p{N}\s-]/gu, '')
            .replace(/\s+/g, '-')),
      );
      if (!ids.has(anchorPart) && !headingSlugs.has(anchorPart.toLowerCase())) {
        broken.push(`${rawTarget} -> missing anchor #${anchorPart}`);
      }
    }
  }
  assert.deepStrictEqual(broken, [], `${relPath} has broken local links:\n${broken.join('\n')}`);
}

const REQUIRED_SSOT_ANCHORS = [
  'surface-matrix',
  'cross-host-installation-matrix',
  'dhpk-installer-root-contract',
  'unified-lifecycle-cli',
  'dhpk-install-status',
  'plan-json-boundary-remediation',
  'claude-asset-installer',
  'install-history',
  'duplicate-discovery-diagnostics',
  'cross-version-release-rehearsal',
];

const REQUIRED_SSOT_CONTRACTS = [
  ['DHPK_INSTALLER_ROOT', /DHPK_INSTALLER_ROOT/],
  ['ADR-0038 explicit non-use of CLAUDE_PLUGIN_ROOT for Codex/Cursor installer data', /CLAUDE_PLUGIN_ROOT/],
  ['ADR-0042 Codex direct .agents/skills discovery', /0042-codex-direct-shared-projection-discovery\.md/],
  ['RETIRED_ROUTE', /RETIRED_ROUTE/],
  ['dhpk-install status --all', /dhpk-install status --all/],
  ['--strict', /--strict/],
  ['--offline', /--offline/],
  ['bare codex rejection exit 64', /codex.*64|64.*codex/i],
  ['VERSION_DRIFT and SOURCE_MISMATCH', /VERSION_DRIFT[\s\S]*SOURCE_MISMATCH|SOURCE_MISMATCH[\s\S]*VERSION_DRIFT/],
  ['dhpk.install-status.v1', /dhpk\.install-status\.v1/],
  ['structured --plan --json boundary remediation', /CHANGES_PENDING/],
  ['0.69.x transition version', /0\.69\.x/],
  ['0.74.x transition version', /0\.74\.x/],
  ['standalone Asset Receipt', /\.dhpk-asset-receipt\.json/],
  ['dhpk.asset-receipt.v1', /dhpk\.asset-receipt\.v1/],
  ['dhpk.asset-plan.v1', /dhpk\.asset-plan\.v1/],
  ['timestamped backup directory', /\.dhpk-asset-backups/],
  ['dual-layer Duplicate Discovery CLI', /check-duplicate-discovery\.js/],
  ['dhpk.duplicate-discovery.v1', /dhpk\.duplicate-discovery\.v1/],
  ['Install History JSONL schema', /dhpk\.install-history\.v1/],
  ['DHPK_INSTALL_HISTORY_FILE', /DHPK_INSTALL_HISTORY_FILE/],
  ['DHPK_NO_INSTALL_HISTORY', /DHPK_NO_INSTALL_HISTORY/],
  ['install-history.jsonl XDG default', /install-history\.jsonl/],
  ['release-rehearsal CLI', /release-rehearsal\.js/],
  ['dhpk.release-rehearsal.v1', /dhpk\.release-rehearsal\.v1/],
];

test('EN and zh-TW platform-installation SSOT share matrix rows, anchors, and contracts', () => {
  const en = readDoc('docs/platform-installation.md');
  const zh = readDoc('docs/platform-installation.zh-TW.md');

  assertLocalLinksResolve('docs/platform-installation.md', en);
  assertLocalLinksResolve('docs/platform-installation.zh-TW.md', zh);

  const enSurfaceRows = extractMatrixRows(en, 'Surface matrix');
  const zhSurfaceRows = extractMatrixRows(zh, 'Surface matrix');
  assert.strictEqual(enSurfaceRows.length, 13, 'EN Surface matrix should cover all 13 rows including dhpk-lite');
  assert.strictEqual(zhSurfaceRows.length, enSurfaceRows.length, 'zh-TW Surface matrix row count must match EN');

  const enHostRows = extractMatrixRows(en, 'Cross-Host installation and verification matrix');
  const zhHostRows = extractMatrixRows(zh, 'Cross-Host installation and verification matrix');
  assert.ok(enHostRows.length >= 8, 'EN cross-Host matrix should cover all Host entrypoints');
  assert.strictEqual(zhHostRows.length, enHostRows.length, 'zh-TW cross-Host matrix row count must match EN');

  const enAnchors = extractAnchorIds(en);
  const zhAnchors = extractAnchorIds(zh);
  for (const anchor of REQUIRED_SSOT_ANCHORS) {
    assert.ok(enAnchors.has(anchor), `EN platform-installation.md missing <a id="${anchor}"></a>`);
    assert.ok(zhAnchors.has(anchor), `zh-TW platform-installation.zh-TW.md missing <a id="${anchor}"></a>`);
  }

  for (const [label, pattern] of REQUIRED_SSOT_CONTRACTS) {
    assert.match(en, pattern, `EN platform-installation.md missing ${label}`);
    assert.match(zh, pattern, `zh-TW platform-installation.zh-TW.md missing ${label}`);
  }
});

const RELEASE_DOCS = ['docs/platform-installation', 'docs/distribution-surfaces', 'RELEASE']
  .flatMap((stem) => [`${stem}.md`, `${stem}.zh-TW.md`]).concat('docs/maintainer/ci-test-selection.md');
// The commands, paths, stage and marker that ended with the three archives.
const RETIRED_BUILD = /distribution +(?:build|agent-plugin|cursor-plugin|agy-plugin)\b|dist\/on-demand|host-packages|requires-on-demand-packages|--(?:agent|cursor)-package|<(?:agent|cursor)-package>/;

test('no release document gives the build of a retired package', () => {
  const problems = RELEASE_DOCS.flatMap((rel) => readDoc(rel).split(/\r?\n/)
    .flatMap((line, index) => (RETIRED_BUILD.test(line) ? [`${rel}:${index + 1}: ${line.match(RETIRED_BUILD)[0]}`] : [])));
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

test('the guides and the surface documents name the last release with the three archives', () => {
  for (const rel of RELEASE_DOCS.filter((name) => /platform-installation|distribution-surfaces/.test(name))) {
    const [, rest] = readDoc(rel).split('<a id="last-release-with-archives"></a>');
    assert.ok(rest, `${rel} has no last-release-with-archives section`);
    // The section is the first heading after the anchor and its text.
    const section = rest.trimStart().split(/\n(?=<a id=|#{2,3} )/)[0];
    assert.ok(section.includes(`**${LAST_UNINSTALL_RELEASE}**`), `${rel} does not name ${LAST_UNINSTALL_RELEASE}`);
    for (const name of ['dhpk-agent', 'dhpk-cursor', 'dhpk-agy']) {
      assert.ok(section.includes(`\`${name}-<version>.tar.gz\``), `${rel} does not name the ${name} archive`);
    }
    for (const anchor of ['native-codex', 'native-cursor', 'native-agy']) {
      assert.ok(section.includes(`#${anchor})`), `${rel} does not link #${anchor}`);
    }
  }
  // The fragment leaves changelog.d with the release that ships it.
  const fragment = 'changelog.d/feat.remove-release-archives.md';
  const short = ['README.md', 'README.zh-TW.md', 'RELEASE.md', 'RELEASE.zh-TW.md']
    .concat(fs.existsSync(path.join(ROOT, fragment)) ? fragment : []);
  for (const rel of short) {
    const named = readDoc(rel).split(/\n\s*\n|\nnote:/).filter((text) => /dhpk-agy/.test(text))
      .flatMap((text) => text.match(/\b\d+\.\d+\.\d+\b/g) || []);
    assert.deepStrictEqual(named, [LAST_UNINSTALL_RELEASE], rel);
  }
});

test('EN and zh-TW skill-platform-migration guides align with platform-installation SSOT and 1580 contracts', () => {
  const en = readDoc('docs/skill-platform-migration.md');
  const zh = readDoc('docs/skill-platform-migration.zh-TW.md');

  assertLocalLinksResolve('docs/skill-platform-migration.md', en);
  assertLocalLinksResolve('docs/skill-platform-migration.zh-TW.md', zh);

  for (const [label, pattern] of [
    ['SSOT link', /platform-installation(?:\.zh-TW)?\.md/],
    ['DHPK_INSTALLER_ROOT', /DHPK_INSTALLER_ROOT/],
    ['ADR-0042 direct .agents/skills discovery', /\.agents\/skills/],
    ['dhpk-install status', /dhpk-install status/],
    ['--plan --json', /--plan --json/],
    ['Asset Receipt', /\.dhpk-asset-receipt\.json/],
    ['Install History env var', /DHPK_INSTALL_HISTORY_FILE/],
    ['Duplicate Discovery check', /check-duplicate-discovery\.js/],
    ['Release rehearsal', /release-rehearsal\.js/],
  ]) {
    assert.match(en, pattern, `EN skill-platform-migration.md missing ${label}`);
    assert.match(zh, pattern, `zh-TW skill-platform-migration.zh-TW.md missing ${label}`);
  }
});

test('harness-setup references align with Asset Receipt and SSOT, with no project sync', () => {
  const claude = readDoc('skills/harness-setup/references/claude-setup.md');
  const manual = readDoc('skills/harness-setup/references/manual-procedure.md');

  assert.match(claude, /\.dhpk-asset-receipt\.json/);
  assert.match(claude, /\.dhpk-asset-backups/);
  assert.match(claude, /https:\/\/github\.com\/hmj1026\/dhpk\/blob\/main\/docs\/platform-installation\.md/);
  assert.doesNotMatch(claude, /differing files are conflicts unless the operator explicitly supplied `--force`/);
  for (const text of [claude, manual]) assert.doesNotMatch(text, /DHPK_INSTALLER_ROOT|\.codex\/\.dhpk-installed\.json/);

  assert.match(manual, /\.dhpk-asset-receipt\.json/);
  assert.match(manual, /\.dhpk-asset-backups/);
});

function surfaceMatrixRow(markdown, needle) {
  const row = extractMatrixRows(markdown, 'Surface matrix').find((line) => line.includes(needle));
  assert.ok(row, `Surface matrix missing row containing ${needle}`);
  return row;
}

function remediationSection(markdown) {
  const start = markdown.indexOf('<a id="dhpk-install-status-remediation"></a>');
  assert.ok(start >= 0, 'missing status remediation anchor');
  const end = markdown.indexOf('<a id="claude-plugin-cache-orphaned"></a>', start);
  assert.ok(end > start, 'missing cache-orphaned anchor after remediation map');
  return markdown.slice(start, end);
}

function surfaceStaleRow(markdown) {
  const row = remediationSection(markdown).split(/\r?\n/).find((line) => line.includes('`SURFACE_STALE`'));
  assert.ok(row, 'status remediation map missing SURFACE_STALE row');
  return row;
}

function lastUninstallSection(markdown, heading) {
  const section = sectionBody(markdown, heading);
  assert.ok(section, `missing heading ${heading}`);
  return section;
}

test('EN and zh-TW platform-installation document Claude CLI update, the AGY and Codex retirements', () => {
  const cases = [
    {
      rel: 'docs/platform-installation.md',
      claudeNeedle: 'Claude Code Full Plugin',
      agyNeedle: '| AGY native plugin |',
      restart: /restart/i,
      requiresClaude: /requires the `claude` binary/,
      reloadInSession: /`\/reload-plugins` applies to the in-session route/,
      retiredHeading: 'Last release with the uninstall',
    },
    {
      rel: 'docs/platform-installation.zh-TW.md',
      claudeNeedle: 'Claude Code 預設',
      agyNeedle: '| AGY native plugin |',
      restart: /重新啟動/,
      requiresClaude: /需要 `claude`/,
      reloadInSession: /`\/reload-plugins` 適用於 session 內途徑/,
      retiredHeading: '最後可解除安裝的版本',
    },
  ];

  for (const spec of cases) {
    const markdown = readDoc(spec.rel);
    const claudeRow = surfaceMatrixRow(markdown, spec.claudeNeedle);
    assert.match(claudeRow, /claude plugin marketplace update dhpk/, `${spec.rel} Claude row missing terminal marketplace update`);
    assert.match(claudeRow, /claude plugin update dhpk@dhpk/, `${spec.rel} Claude row missing terminal plugin update`);
    assert.match(claudeRow, spec.restart, `${spec.rel} Claude row missing terminal restart`);
    assert.match(claudeRow, spec.reloadInSession, `${spec.rel} Claude row missing in-session /reload-plugins`);
    assert.match(claudeRow, spec.requiresClaude, `${spec.rel} Claude row missing claude binary requirement`);

    const agyRow = surfaceMatrixRow(markdown, spec.agyNeedle);
    assert.match(agyRow, /#last-release-with-uninstall\b/, `${spec.rel} AGY row missing the removal`);
    assert.match(agyRow, /dhpk-install agy-plugin status/, `${spec.rel} AGY row missing status`);
    assert.doesNotMatch(agyRow, /distribution build|install-agy-plugin\.js/, `${spec.rel} AGY row names a retired write`);

    const staleRow = surfaceStaleRow(markdown);
    assert.doesNotMatch(staleRow, /agy-plugin|dhpk-agy/, `${spec.rel} SURFACE_STALE row still offers an AGY update`);

    const retired = lastUninstallSection(markdown, spec.retiredHeading);
    assert.match(retired, /RETIRED_ROUTE/, `${spec.rel} section must state the retirement`);
    assert.doesNotMatch(retired, /--migrate|--update\b|codex-sync (install|update) --/, `${spec.rel} section names a retired write`);
  }
});

const GUIDE_DOCS = [
  'docs/platform-installation.md',
  'docs/platform-installation.zh-TW.md',
  'docs/basic-operations.md',
  'docs/basic-operations.zh-TW.md',
  'README.md',
  'README.zh-TW.md',
];
const NATIVE_CLAIM = /Supported native route|支援的原生途徑/;
const HOST_NAMES = { codex: /\bCodex\b/, cursor: /\bCursor\b/, agy: /\bAGY\b/, grok: /\bGrok Build\b/ };

// A guide line claims support for every Host that it names beside the phrase.
function nativeClaimProblems(docs, evidence) {
  const problems = [];
  for (const [rel, markdown] of Object.entries(docs)) {
    const claims = markdown.split(/\r?\n/).filter((line) => NATIVE_CLAIM.test(line));
    for (const [host, name] of Object.entries(HOST_NAMES)) {
      const claimed = claims.some((line) => name.test(line));
      const result = evidence.hosts[host]?.result;
      if (claimed && result !== 'PASS') problems.push(`${rel}: calls the ${host} native route supported, but its record is ${result}`);
      if (!claimed && result === 'PASS') problems.push(`${rel}: ${host} has a PASS record but no supported native route`);
    }
  }
  return problems;
}

function guideDocs() {
  return Object.fromEntries(GUIDE_DOCS.map((rel) => [rel, readDoc(rel)]));
}

function passingEvidence() {
  const record = { result: 'PASS', clientVersion: '1.0.0', date: '2026-01-01', packageVersion: PKG_VERSION, checks: [{ name: 'install', result: 'PASS' }] };
  return { schema: 'dhpk.native-route-evidence.v1', hosts: Object.fromEntries(HOST_IDS.map((id) => [id, record])) };
}

function commandBlocks(markdown, anchor) {
  const [, rest = ''] = markdown.split(`<a id="${anchor}"></a>`);
  const section = rest.split('<a id=')[0];
  return [...section.matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((match) => match[1].trim().split('\n'));
}

// The blocks of a native section are install, update and removal, in that order;
// Grok Build adds a check of the installed plugin.
const NATIVE_BLOCKS = { codex: 3, agy: 3, grok: 4 };

function nativeCommandProblems(rel, markdown) {
  return Object.values(NATIVE_HOSTS).flatMap((host) => {
    const blocks = commandBlocks(markdown, `native-${host.id}`);
    const [install = [], update = [], remove = []] = blocks;
    const count = blocks.length === NATIVE_BLOCKS[host.id]
      ? []
      : [`${rel}: ${host.id} section has ${blocks.length} command blocks, expected ${NATIVE_BLOCKS[host.id]}`];
    return count.concat(Object.entries({ install, update, remove }).flatMap(([field, lines]) => {
      const found = lines.map((line) => line.replace(/\s+#.*$/, ''));
      const wanted = host[field].map((command) => command.replace(PACKAGE, 'dist/plugin'));
      return JSON.stringify(found) === JSON.stringify(wanted)
        ? []
        : [`${rel}: ${host.id} ${field} gives ${JSON.stringify(found)}, the registry gives ${JSON.stringify(wanted)}`];
    }));
  });
}

const INSTALL_GUIDES = ['docs/platform-installation.md', 'docs/platform-installation.zh-TW.md'];

test('the commands of each native section are those of the registry', () => {
  const problems = INSTALL_GUIDES.flatMap((rel) => nativeCommandProblems(rel, readDoc(rel)));
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

const SHORT_GUIDES = ['README', 'docs/basic-operations'].flatMap((name) => [`${name}.md`, `${name}.zh-TW.md`]);

// The short guides repeat the registry by hand: install, update and removal of
// each Host, in that order. A checkout needs its own update before a reinstall.
function shortGuideProblems(rel, markdown) {
  const [, rest = ''] = markdown.split('<a id="native-routes"></a>');
  const [, body = ''] = rest.split(/^### /m);
  const lines = [...body.matchAll(/^```bash\n([\s\S]*?)^```/gm)].flatMap((match) => match[1].split('\n'))
    .map((line) => line.replace(/(?:^|\s+)#.*$/, '').trim());
  return Object.values(NATIVE_HOSTS).flatMap((host) => {
    const found = lines.filter((line) => line.includes(`${host.client} plugin `)).flatMap((line) => line.split(' && '));
    const refresh = host.install.some((command) => command.includes(PACKAGE)) ? ['git pull'] : [];
    const wanted = [...host.install, ...refresh, ...host.update, ...host.remove].map((command) => command.replace(PACKAGE, 'dist/plugin'));
    return JSON.stringify(found) === JSON.stringify(wanted)
      ? []
      : [`${rel}: the ${host.name} commands are ${JSON.stringify(found)}; NATIVE_HOSTS in scripts/lib/native-hosts.js gives ${JSON.stringify(wanted)}`];
  });
}

test('the native commands of the README and of the basic guide are those of the registry', () => {
  const problems = SHORT_GUIDES.flatMap((rel) => shortGuideProblems(rel, readDoc(rel)));
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

// #2613: v0.108.2 gave these two updates, and neither one got a new version.
test('a short guide that leaves out the step for the new version is reported', () => {
  for (const rel of SHORT_GUIDES) {
    for (const [step, host] of [['codex plugin marketplace upgrade dhpk && ', 'Codex'], ['git pull && ', 'Antigravity CLI']]) {
      const markdown = readDoc(rel);
      assert.ok(markdown.includes(step), `${rel}: ${step}`);
      const problems = shortGuideProblems(rel, markdown.replace(step, ''));
      assert.ok(problems.length === 1 && problems[0].startsWith(`${rel}: the ${host} commands`), problems.join('\n'));
    }
  }
});

test('one command that differs in a guide is reported', () => {
  for (const rel of INSTALL_GUIDES) {
    const markdown = readDoc(rel);
    for (const [from, to, field] of [
      ['codex plugin marketplace remove dhpk\n', 'codex plugin marketplace remove other\n', 'codex remove'],
      ['```bash\nagy plugin install dist/plugin\n', '```bash\nagy plugin add dist/plugin\n', 'agy install'],
      ['grok plugin install dhpk --trust\n', 'grok plugin install dhpk\n', 'grok install'],
      ['```bash\ngrok plugin uninstall dhpk\n', '```bash\ngrok plugin uninstall other\n', 'grok remove'],
    ]) {
      assert.ok(markdown.includes(from), `${rel}: ${from}`);
      const problems = nativeCommandProblems(rel, markdown.replace(from, to));
      assert.ok(problems.some((problem) => problem.startsWith(`${rel}: ${field} `)), `${field}: ${problems.join('\n')}`);
    }
  }
});

test('a command block that a native section gains is reported', () => {
  for (const rel of INSTALL_GUIDES) {
    const anchor = '<a id="native-codex"></a>';
    const grown = readDoc(rel).replace(anchor, `${anchor}\n\n\`\`\`bash\ncodex plugin list\n\`\`\`\n`);
    assert.ok(nativeCommandProblems(rel, grown).includes(`${rel}: codex section has 4 command blocks, expected 3`), rel);
  }
});

test('a supported native route without a PASS record is reported by Host', () => {
  const evidence = passingEvidence();
  assert.deepStrictEqual(validateEvidence(evidence), []);
  assert.deepStrictEqual(nativeClaimProblems(guideDocs(), evidence), []);
  evidence.hosts.agy = { ...evidence.hosts.agy, result: 'FAIL', reason: 'CHECK_FAILED' };
  const problems = nativeClaimProblems(guideDocs(), evidence);
  assert.strictEqual(problems.length, GUIDE_DOCS.length, problems.join('\n'));
  assert.ok(problems.every((problem) => problem.includes('agy native route')), problems.join('\n'));
});

// #2542: Cursor has no record, so no guide line may claim it.
test('a claim of a supported Cursor route is reported', () => {
  const docs = { 'guide.md': '**Supported native route** for Codex, Cursor, AGY and Grok Build.' };
  assert.deepStrictEqual(nativeClaimProblems(docs, passingEvidence()),
    ['guide.md: calls the cursor native route supported, but its record is undefined']);
});

// The Hosts in the sentence of a release guide that says what the gate asks of
// `native-route-evidence.json`; none when that sentence is gone.
function releaseGateHosts(markdown) {
  return markdown.replace(/\s*\n\s*/g, ' ').split(/(?<=\. )|(?<=[。；])/)
    .filter((sentence) => sentence.includes('native-route-evidence.json'))
    .flatMap((sentence) => [...sentence.matchAll(/`([a-z][a-z0-9-]*)`/g)].map((match) => match[1]));
}

test('both release guides name the Hosts of the registry for the native route gate', () => {
  for (const rel of ['RELEASE.md', 'RELEASE.zh-TW.md']) {
    assert.deepStrictEqual(releaseGateHosts(readDoc(rel)), [...HOST_IDS], rel);
  }
});

// The alt text and the URL of the native routes badge of a README.
function routeBadge(markdown) {
  const badge = /\[!\[([^\]]*)\]\((https:\/\/img\.shields\.io\/badge\/native%20routes-[^)]*)\)\]/;
  const [, alt = '', url = ''] = badge.exec(markdown) || [];
  return [alt, decodeURIComponent(url)];
}

test('both README badges name every Host of the registry', () => {
  for (const rel of ['README.md', 'README.zh-TW.md']) {
    for (const text of routeBadge(readDoc(rel))) {
      assert.deepStrictEqual(HOST_IDS.filter((id) => !HOST_NAMES[id].test(text)), [], `${rel}: ${text}`);
    }
  }
});

test('the native-cursor section keeps its commands and says that no release gate verifies them', () => {
  for (const [rel, unverified, desktop] of [
    ['docs/platform-installation.md', /not verified by a release gate/, /Cursor desktop app only/],
    ['docs/platform-installation.zh-TW.md', /未經 release gate 驗證/, /僅適用於 Cursor desktop app/],
  ]) {
    const markdown = readDoc(rel);
    const section = markdown.split('<a id="native-cursor"></a>')[1].split('<a id=')[0];
    assert.match(section, unverified, rel);
    assert.match(section, desktop, rel);
    assert.deepStrictEqual(commandBlocks(markdown, 'native-cursor').map((lines) => lines.length), [2, 2], rel);
  }
});

test('an evidence record with an unknown Host or result is invalid', () => {
  const evidence = passingEvidence();
  evidence.hosts.windsurf = evidence.hosts.codex;
  evidence.hosts.agy = { ...evidence.hosts.agy, result: 'OK' };
  assert.deepStrictEqual(validateEvidence(evidence), ['unknown Host: windsurf', 'agy: unknown result OK']);
});

test('a record that is not PASS still needs a list of checks', () => {
  const evidence = passingEvidence();
  evidence.hosts.agy = { result: 'FAIL', reason: 'HOST_FAILED', checks: 'none' };
  assert.deepStrictEqual(validateEvidence(evidence), ['agy: checks must be a list']);
});

test('the guide calls a native route supported only when its record is PASS', () => {
  const evidence = readEvidence(ROOT);
  assert.deepStrictEqual(validateEvidence(evidence), []);
  assert.deepStrictEqual(nativeClaimProblems(guideDocs(), evidence), []);
});

const USER_DOCS = [
  'docs/platform-installation', 'docs/basic-operations', 'docs/distribution-surfaces',
  'docs/skill-platform-migration', 'README', 'codex/README',
].flatMap((stem) => [`${stem}.md`, `${stem}.zh-TW.md`]).concat('codex/guidance.md');

// A passage that explains the refusal says so with this comment on the line
// above it; the comment needs a reason and covers only that passage.
const REFUSAL_MARKER = /^<!-- retired-command: \S.* -->$/;
// Options, each with or without a value, may stand before the action. A value
// is never a known action: `--yes uninstall` leaves `uninstall` as the action.
const DHPK_INSTALL = /dhpk[- ]install +(<[^>]+>|[a-z-]+)(?: +--[a-z-]+(?:[ =](?:<[^>]+>|(?!(?:plan|status|verify|install|update|uninstall)(?![\w/-]))[^\s`<-][^\s`]*))?)* +(<[^>]+>|[a-z][a-z-]*)/g;
// A retired write that a code span gives without the installer name.
const BARE_WRITE = /(?<=`)(?:update --migrate|--migrate --update|cursor update)\b[^`]*(?=`)/g;
const SYNC_SCRIPT = /install-(?:codex-skills|cursor-harness)\.sh/g;
// The scripts are deleted: every call of one is retired. The AGY installer needs
// an action, so only a name with an action is a call.
const AGY_ACTION = '(?:plan|status|install|update|migrate|uninstall|rollback)';
const AGY_SCRIPT = new RegExp(
  `install-agy-plugin\\.js["'\`]?\\s+(?:的\\s*)?(?:--[a-z-]+(?:[= ]\\S+)?\\s+)*["'\`]?<?(${AGY_ACTION}(?:\\|${AGY_ACTION})*)`,
  'g',
);
// What may follow a script name that no `bash` precedes, to make it a call.
const FLAG_AFTER = /^["'`]?\s*(?:(?:or|或)\s*)?["'`]?--/;

// The retired surfaces that a surface token stands for. `<surface>` is the one
// the passage names.
function surfacesOf(token, passage) {
  if (token === '<surface>') return Object.keys(ROUTES).filter((name) => passage.includes(`\`${name}\``));
  return token.replace(/[<>]/g, '').split('|').filter((name) => Object.hasOwn(ROUTES, name));
}

function refusedCommands(line, passage) {
  const found = [];
  for (const [command, surface, action] of line.matchAll(DHPK_INSTALL)) {
    const actions = action.replace(/[<>]/g, '').split('|').filter((name) => name !== 'action');
    if (surfacesOf(surface, passage).some((name) => actions.some((item) => retiredRoute(name, item)))) found.push(command);
  }
  for (const [command] of line.matchAll(AGY_SCRIPT)) found.push(command);
  return found;
}

// The arguments of one call: up to the next command or comment, and up to the
// end of a code span that holds both the script and arguments.
function callArguments(before, after) {
  const command = after.split(/[|;]|&&|\s#/)[0];
  const inSpan = before.split('`').length % 2 === 0;
  // `<--uninstall|--recover>` is one argument, not a pipe.
  const args = /<[^>]*$/.test(command) ? after.slice(0, after.indexOf('>') + 1) : command;
  return inSpan && !args.startsWith('`') ? args.split('`')[0] : args;
}

function refusedScriptCalls(line, inFence) {
  return [...line.matchAll(SYNC_SCRIPT)].filter((match) => {
    const before = line.slice(0, match.index);
    const after = line.slice(match.index + match[0].length);
    const args = callArguments(before, after);
    const called = inFence || /\bbash\s+\S*$/.test(before) || FLAG_AFTER.test(args);
    return called;
  }).map((match) => match[0]);
}

function retiredCommandProblems(rel, markdown) {
  const lines = markdown.replace(/\\\|/g, '|').split(/\r?\n/);
  const problems = [];
  let inFence = false;
  let allowed = false;
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) { inFence = !inFence; return; }
    if (REFUSAL_MARKER.test(line)) { allowed = true; return; }
    if (!line.trim()) { allowed = false; return; }
    if (allowed) return;
    // A table row is its own passage; prose is read with its paragraph.
    let start = index;
    let end = index;
    while (!line.startsWith('|') && lines[start - 1]?.trim()) start -= 1;
    while (!line.startsWith('|') && lines[end + 1]?.trim()) end += 1;
    const passage = lines.slice(start, end + 1).join('\n');
    const bare = [...line.matchAll(BARE_WRITE)].map(([command]) => command);
    for (const command of [...refusedCommands(line, passage), ...refusedScriptCalls(line, inFence), ...bare]) {
      problems.push(`${rel}:${index + 1}: ${command}`);
    }
  });
  return problems;
}

test('the retired command scan reads each form and honours only its marker', () => {
  const problems = (text) => retiredCommandProblems('x.md', text).length;
  for (const text of [
    'Run `dhpk-install cursor plan --json`.',
    '`codex-sync` and `cursor`: `dhpk-install <surface> update`.',
    '`dhpk-install <codex-sync\\|cursor> plan`',
    '```bash\nbash /x/install-codex-skills.sh\n```',
    'After `install-cursor-harness.sh` or `--update`, choose it.',
    '<!-- retired-command: -->\ndhpk-install cursor update',
    '<!-- retired-command: refusal -->\n\ndhpk-install cursor update',
    'Run `dhpk-install agy-plugin plan`.',
    '`dhpk-install <agent-plugin\\|agy-plugin> verify`',
    '`agent-plugin`: `dhpk-install <surface> update`.',
    'node scripts/ci/install-agy-plugin.js --source /x install',
    'Use `install-agy-plugin.js migrate` instead.',
    '`install-agy-plugin.js <status\\|update> --target <root>`',
    'Then run dhpk-install cursor --yes update to refresh.',
    'Then run `update --migrate`.',
    'Then run `--migrate --update`.',
    'Then run `cursor update`.',
    '`dhpk-install cursor --project-root x update`',
    '`dhpk-install codex-sync --offline --project-root <dir> plan`',
    '`bash /x/install-codex-skills.sh --update` or `--uninstall`.',
    '```bash\nbash /x/install-codex-skills.sh --force # not --uninstall\n```',
    '| `bash /x/install-cursor-harness.sh` | then `--uninstall` it |',
    'Run dhpk-install cursor --yes uninstall to clean up.',
    'Run `dhpk-install cursor <status|uninstall>` or `dhpk-install claude update`.',
    'node scripts/ci/install-agy-plugin.js <status|uninstall|rollback> --target <root>',
    'bash /x/install-codex-skills.sh <--uninstall|--recover>',
    'Run `bash "$ROOT/install-codex-skills.sh" --project-root <dir> --uninstall`.',
    'The script `install-codex-skills.sh` `--uninstall` removes it.',
    'Run `dhpk-install codex-sync status`.',
  ]) assert.strictEqual(problems(text), 1, text);
  for (const text of [
    'Run dhpk-install cursor --yes status to check.',
    'Run `dhpk-install cursor <status>` or `dhpk-install claude update`.',
    'The `claude` row: `dhpk-install <surface> plan`.',
    'The installer `install-agy-plugin.js` is retired; `dhpk-install agy-plugin status` stays.',
    'The installer of `install-codex-skills.sh` and `install-cursor-harness.sh`.',
    'Run `dhpk-install cursor --project-root x status`, then `dhpk-install claude --offline update`.',
    'The `agy-plugin` route runs `migrate` instead of `update`.',
    '<!-- retired-command: explains the refusal -->\n`dhpk-install cursor update` ends with `RETIRED_ROUTE`.',
  ]) assert.strictEqual(problems(text), 0, text);
});

test('no user document gives a command of a retired route', () => {
  const skillDocs = fs.readdirSync(path.join(ROOT, 'skills', 'harness-setup'), { recursive: true })
    .filter((name) => name.endsWith('.md'))
    .map((name) => path.join('skills', 'harness-setup', name));
  const problems = [...USER_DOCS, ...skillDocs].flatMap((rel) => retiredCommandProblems(rel, readDoc(rel)));
  assert.deepStrictEqual(problems, [], problems.join('\n'));
});

run('platform-installation-docs-parity');
