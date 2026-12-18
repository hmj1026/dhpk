#!/usr/bin/env node
'use strict';

// Reports authoritative asset counts and checks machine-readable distribution
// invariants. Human-readable prose counts are informational and are not gated.
//
//   node scripts/ci/catalog.js            print the count table
//   node scripts/ci/catalog.js --check    validate the retired Codex MCP surface,
//                                          profile projection sets, and skills/INDEX.md
//   node scripts/ci/catalog.js --check all  same as --check
//   node scripts/ci/catalog.js --write    regenerate manifests/profile-projection-sets.json
//
// --check also fails when manifests/profile-projection-sets.json (the per-profile,
// per-Host skill sets the native installers project into the Shared Project
// Projection, ADR-0023) is stale against install-profiles + the inventory.

const fs = require('fs');
const path = require('path');
const { CODEX_MCP_COMMAND_NAMES, collectInventory } = require('../lib/asset-inventory');
const { computeScopedCounts } = require('../lib/distribution-inventory');
const { validateDirectoryPlugin } = require('./validate-directory-plugin');
const {
  MANIFEST_REL: PROJECTION_SETS_REL,
  computeProfileProjectionSets,
  formatProfileProjectionSets,
  diffProfileProjectionSets,
  describeDrift,
} = require('../lib/profile-projection-sets');

const ROOT = path.join(__dirname, '..', '..');
const p = (...s) => path.join(ROOT, ...s);
const INVENTORY_REL = 'manifests/distribution-inventory.json';
const SKILLS_INDEX_REL = 'skills/INDEX.md';
const SKILL_INDEX_ROW_RE = /^\| \[([^\]]+)\]\(([^)]+)\) \| `([^`]+)` \|/;
// Codex MCP is retired. Keep this as an exact zero policy rather than a
// ceiling: a newly introduced grant must fail CI even if it is the first one.
const RETIRED_CODEX_MCP_SURFACE = Object.freeze({ skills: 0, commands: 0, commandGrants: 0 });

function computeCounts() {
  return collectInventory(ROOT).counts;
}

function retiredCodexMcpErrors(counts, inventory) {
  const errors = [];
  if (counts.mcpCodexSkills !== RETIRED_CODEX_MCP_SURFACE.skills) {
    errors.push(`MCP-backed Codex skill surface is retired: expected ${RETIRED_CODEX_MCP_SURFACE.skills}, computed ${counts.mcpCodexSkills}`);
  }
  if (counts.codexCommands !== RETIRED_CODEX_MCP_SURFACE.commands) {
    errors.push(`MCP-backed Codex command surface is retired: expected ${RETIRED_CODEX_MCP_SURFACE.commands}, computed ${counts.codexCommands}`);
  }
  if (counts.mcpCodexCommands !== RETIRED_CODEX_MCP_SURFACE.commandGrants) {
    errors.push(`MCP-backed Codex command grants are retired: expected ${RETIRED_CODEX_MCP_SURFACE.commandGrants}, computed ${counts.mcpCodexCommands}`);
  }
  const unexpected = (inventory && inventory.paths && Array.isArray(inventory.paths.mcpCodexCommands)
    ? inventory.paths.mcpCodexCommands
    : [])
    .map((filePath) => path.basename(filePath))
    .filter((name) => !CODEX_MCP_COMMAND_NAMES.includes(name));
  if (unexpected.length > 0) {
    errors.push(`MCP-backed Codex command grant found outside the retired zero-grant surface: ${unexpected.join(', ')}`);
  }
  return errors;
}

function readJsonFile(rel) {
  return JSON.parse(fs.readFileSync(p(rel), 'utf8'));
}

// Returns the number of stale (profile, Host) projection sets. --write
// regenerates the manifest; --check reports each stale set by name.
function checkOrWriteProjectionSets({ write }) {
  let expected;
  try {
    expected = computeProfileProjectionSets({
      inventory: readJsonFile('manifests/distribution-inventory.json'),
      profiles: readJsonFile('manifests/install-profiles.json'),
      moduleCatalog: readJsonFile('manifests/module-catalog.json'),
    });
  } catch (error) {
    console.error(`DRIFT ${PROJECTION_SETS_REL}: cannot generate projection sets: ${error.message}`);
    return 1;
  }
  const expectedText = formatProfileProjectionSets(expected);
  const fp = p(PROJECTION_SETS_REL);
  const actualText = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : null;
  if (actualText === expectedText) return 0;
  if (write) {
    fs.writeFileSync(fp, expectedText);
    console.log(`FIX ${PROJECTION_SETS_REL}: regenerated per-profile projection sets`);
    return 0;
  }
  if (actualText === null) {
    console.error(`DRIFT ${PROJECTION_SETS_REL}: file is missing; run catalog.js --write`);
    return 1;
  }
  let declared;
  try {
    declared = JSON.parse(actualText);
  } catch (error) {
    console.error(`DRIFT ${PROJECTION_SETS_REL}: invalid JSON (${error.message}); run catalog.js --write`);
    return 1;
  }
  const drift = diffProfileProjectionSets(declared, expected);
  for (const entry of drift) console.error(`DRIFT ${PROJECTION_SETS_REL}: ${describeDrift(entry)}`);
  if (drift.length === 0) {
    console.error(`DRIFT ${PROJECTION_SETS_REL}: content differs from the generated manifest; run catalog.js --write`);
    return 1;
  }
  return drift.length;
}

function checkSkillsIndex() {
  let distInventory;
  try {
    distInventory = readJsonFile(INVENTORY_REL);
  } catch (error) {
    console.error(`DRIFT ${SKILLS_INDEX_REL}: cannot read ${INVENTORY_REL}: ${error.message}`);
    return 1;
  }
  if (!distInventory || !Array.isArray(distInventory.skills)) {
    console.error(`DRIFT ${SKILLS_INDEX_REL}: ${INVENTORY_REL} skills field is not an array`);
    return 1;
  }

  const indexPath = p(SKILLS_INDEX_REL);
  let text;
  try {
    text = fs.readFileSync(indexPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      if (distInventory.skills.length === 0) return 0;
      console.error(`DRIFT ${SKILLS_INDEX_REL}: file is missing`);
    } else {
      console.error(`DRIFT ${SKILLS_INDEX_REL}: cannot read file: ${error.message}`);
    }
    return 1;
  }

  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const match = SKILL_INDEX_ROW_RE.exec(line);
    if (match) rows.push({ name: match[1], target: match[2], id: match[3] });
  }

  if (distInventory.skills.length > 0 && rows.length === 0) {
    console.error(`DRIFT ${SKILLS_INDEX_REL}: no skill rows found`);
    return 1;
  }

  const byName = new Map();
  for (const skill of distInventory.skills) {
    byName.set(skill.name, skill.id);
  }

  const errors = [];
  const seenCounts = new Map();
  for (const { name, target, id } of rows) {
    const count = (seenCounts.get(name) || 0) + 1;
    seenCounts.set(name, count);
    if (count === 2) {
      errors.push(`row [${name}] appears more than once`);
    }
    if (count > 1) continue;

    if (!byName.has(name)) {
      errors.push(`row [${name}] has no inventory skill`);
    } else if (id !== byName.get(name)) {
      errors.push(`row [${name}] lists stable ID ${id} but the inventory id is ${byName.get(name)}`);
    }

    const expectedTarget = `${name}/SKILL.md`;
    if (target !== expectedTarget) {
      errors.push(`row [${name}] link target is ${target} but must be ${expectedTarget}`);
    } else if (path.basename(name) === name && name !== '.' && name !== '..' && !name.includes('\\')) {
      if (!fs.existsSync(p('skills', name, 'SKILL.md'))) {
        errors.push(`row [${name}] links to missing file skills/${expectedTarget}`);
      }
    } else {
      errors.push(`row [${name}] link target is ${target} and must not escape skills/`);
    }
  }

  for (const skill of distInventory.skills) {
    if (!seenCounts.has(skill.name)) {
      errors.push(`inventory skill ${skill.name} (${skill.id}) has no row`);
    }
  }

  for (const error of errors) console.error(`DRIFT ${SKILLS_INDEX_REL}: ${error}`);
  return errors.length;
}

function checkOrWrite({ write }) {
  const inventory = collectInventory(ROOT);
  const retirementErrors = retiredCodexMcpErrors(inventory.counts, inventory);
  for (const error of retirementErrors) console.error(`RETIREMENT ${error}`);
  if (retirementErrors.length > 0) return 1;

  const staleProjectionSets = checkOrWriteProjectionSets({ write });
  if (write) return staleProjectionSets > 0 ? 1 : 0;
  if (staleProjectionSets > 0) {
    if (fs.existsSync(p(INVENTORY_REL))) checkSkillsIndex();
    console.error(`FAIL [catalog]: ${staleProjectionSets} projection set(s) in ${PROJECTION_SETS_REL} are stale.`);
    return 1;
  }

  const directoryPkgDir = p('dist', 'claude-directory', 'package');
  if (fs.existsSync(directoryPkgDir)) {
    const dirResult = validateDirectoryPlugin(directoryPkgDir, { root: ROOT });
    if (!dirResult.ok) {
      for (const e of dirResult.errors) {
        console.error(`DRIFT dist/claude-directory/package: ${e.file} (${e.rule}): ${e.message}`);
      }
      return 1;
    }
  }

  if (checkSkillsIndex() > 0) return 1;

  console.log('PASS [catalog]: retired Codex MCP surface, profile projection sets, and skills/INDEX.md are current.');
  return 0;
}

function printTable() {
  const c = computeCounts();
  console.log('dhpk catalog:');
  console.log(`  agents:   ${c.agentsTotal}  (root ${c.agentsRoot} + module ${c.agentsModule})`);
  console.log(`  skills:   ${c.skillsTotal}  (base ${c.skillsBase} + module ${c.skillsModule})`);
  console.log(`  commands: ${c.commands}`);
  console.log(`  modules:  ${c.modules}`);
  console.log(`  codex:    ${c.mcpCodexSkills} MCP-backed skills + ${c.codexCommands} commands`);
  console.log(`  hooks:    ${c.hookEvents} events (hooks/hooks.json)`);

  const inventoryPath = p('manifests', 'distribution-inventory.json');
  if (fs.existsSync(inventoryPath)) {
    const dist = computeScopedCounts(JSON.parse(fs.readFileSync(inventoryPath, 'utf8')));
    // Scoped, independently-derived counts (harness-count-integrity spec):
    // a documentation claim about the default install surface must cite
    // claudePublished/codexPublished/promotedCore, never the canonical total.
    console.log(
      `  distribution: canonical ${dist.canonical} = promoted-core ${dist.promotedCore} + optional ${dist.optional} + experimental ${dist.experimental} + deprecated ${dist.deprecated}`
    );
    console.log(`                claude-published ${dist.claudePublished}, claude-directory ${dist.claudeDirectoryPublished}, codex-published ${dist.codexPublished}`);
  }
}

const args = process.argv.slice(2);
if (args.includes('--check')) process.exit(checkOrWrite({ write: false }));
else if (args.includes('--write')) process.exit(checkOrWrite({ write: true }));
else printTable();
