'use strict';

// Validate trap-sheet reachability, loader module-id map integrity, and
// distribution-inventory coverage for agent-traps/<role>/<stem>.md.

const fs = require('node:fs');
const path = require('node:path');

const LOADER_REL = 'agent-traps/_common/trap-sheet-loader.md';
const CATALOG_REL = 'manifests/module-catalog.json';
const INVENTORY_REL = 'manifests/distribution-inventory.json';
const MAP_HEADING = '## Module-id to sheet-id map';

const INVENTORY_EXEMPTIONS = Object.freeze({
  'performance-analyzer': 'No Codex role exists for performance-analyzer, so its trap sheets are not Codex supporting assets.',
  'silent-failure-hunter': 'No Codex role exists for silent-failure-hunter, so its trap sheets are not Codex supporting assets.',
});

function isUnsafeId(value) {
  return !value || value.includes('/') || value.includes('\\') || value.includes('..');
}

function readTextFile(root, relPath, errors) {
  const fullPath = path.join(root, ...relPath.split('/'));
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch (error) {
    errors.push(`${relPath} — cannot read file: ${error.message}`);
    return null;
  }
}

function readJsonFile(root, relPath, label, errors) {
  const fullPath = path.join(root, ...relPath.split('/'));
  if (!fs.existsSync(fullPath)) {
    errors.push(`${relPath} — missing ${label}`);
    return null;
  }
  const raw = readTextFile(root, relPath, errors);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    errors.push(`${relPath} — invalid JSON: ${error.message}`);
    return null;
  }
}

function stripToken(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitTableRow(line) {
  const trimmed = line.trim();
  const inner = trimmed.slice(1, trimmed.endsWith('|') ? -1 : undefined);
  return inner.split('|').map((cell) => cell.trim());
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function parseLoaderMap(content, errors) {
  const mapRows = new Map();
  const lines = content.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => line.trim() === MAP_HEADING);
  if (headingIndex === -1) {
    errors.push(`${LOADER_REL} — missing map section '${MAP_HEADING}'`);
    return mapRows;
  }

  const sectionLines = [];
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^##\s/.test(line)) break;
    sectionLines.push(line);
  }

  const tableLines = sectionLines.filter((line) => line.trim().startsWith('|'));
  if (tableLines.length === 0) {
    errors.push(`${LOADER_REL} — missing map table under '${MAP_HEADING}'`);
    return mapRows;
  }

  const headerCells = splitTableRow(tableLines[0]);
  if (headerCells.length !== 2) {
    errors.push(`${LOADER_REL} — invalid map table header (expected 2 cells): ${tableLines[0].trim()}`);
    return mapRows;
  }

  let dataStart = 1;
  if (tableLines.length > 1 && isSeparatorRow(splitTableRow(tableLines[1]))) {
    dataStart = 2;
  }

  if (tableLines.length <= dataStart) {
    errors.push(`${LOADER_REL} — map table under '${MAP_HEADING}' has no data rows`);
    return mapRows;
  }

  for (let i = dataStart; i < tableLines.length; i += 1) {
    const trimmed = tableLines[i].trim();
    const cells = splitTableRow(trimmed);
    if (cells.length !== 2) {
      errors.push(`${LOADER_REL} — invalid map table row (expected 2 cells): ${trimmed}`);
      continue;
    }

    const moduleId = stripToken(cells[0]);
    if (isUnsafeId(moduleId)) {
      errors.push(`${LOADER_REL} — invalid module id in map table row: ${trimmed}`);
      continue;
    }

    const rawSheetIds = cells[1].split(',').map(stripToken).filter(Boolean);
    if (rawSheetIds.length === 0) {
      errors.push(`${LOADER_REL} — invalid map table row (empty sheet ids): ${trimmed}`);
      continue;
    }

    const unsafeSheet = rawSheetIds.find(isUnsafeId);
    if (unsafeSheet !== undefined) {
      errors.push(`${LOADER_REL} — invalid sheet id '${unsafeSheet}' in map table row: ${trimmed}`);
      continue;
    }

    if (mapRows.has(moduleId)) {
      errors.push(`${LOADER_REL} — duplicate module id '${moduleId}' in map table row: ${trimmed}`);
      continue;
    }

    mapRows.set(moduleId, rawSheetIds);
  }

  return mapRows;
}

function loadCatalogModules(root, errors) {
  const catalog = readJsonFile(root, CATALOG_REL, 'module catalog', errors);
  if (catalog === null) return null;
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.stacks)) {
    errors.push(`${CATALOG_REL} — expected a 'stacks' array`);
    return null;
  }
  const modules = new Map();
  for (const stack of catalog.stacks) {
    if (!stack || typeof stack.id !== 'string' || isUnsafeId(stack.id)) {
      errors.push(`${CATALOG_REL} — invalid stack entry id`);
      continue;
    }
    const versions = Array.isArray(stack.versions) ? stack.versions : [];
    for (const version of versions) {
      if (!version || typeof version.module !== 'string' || isUnsafeId(version.module)) {
        errors.push(`${CATALOG_REL} — invalid module id under stack '${stack.id}'`);
        continue;
      }
      modules.set(version.module, stack.id);
    }
  }
  return modules;
}

function loadInventorySources(root, errors) {
  const inventory = readJsonFile(root, INVENTORY_REL, 'distribution inventory', errors);
  if (inventory === null) return null;
  if (!inventory || typeof inventory !== 'object' || !Array.isArray(inventory.supporting_assets)) {
    errors.push(`${INVENTORY_REL} — expected a 'supporting_assets' array`);
    return null;
  }
  const sources = new Set();
  for (const entry of inventory.supporting_assets) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.source === 'string') sources.add(entry.source);
    if (typeof entry.canonical_source === 'string') sources.add(entry.canonical_source);
  }
  return sources;
}

function collectTrapSheetErrors(root, options = {}) {
  const exemptions = options.exemptions || INVENTORY_EXEMPTIONS;
  const errors = [];
  const trapsDir = path.join(root, 'agent-traps');
  if (!fs.existsSync(trapsDir)) return errors;

  let topEntries;
  try {
    topEntries = fs.readdirSync(trapsDir, { withFileTypes: true });
  } catch (error) {
    errors.push(`agent-traps — cannot read directory: ${error.message}`);
    return errors;
  }

  const roles = [];
  const sheets = [];
  for (const entry of topEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name === '_common') continue;
    const role = entry.name;
    if (isUnsafeId(role)) {
      errors.push(`agent-traps/${role}/ — unsafe role directory name`);
      continue;
    }
    roles.push(role);
    const roleDir = path.join(trapsDir, role);
    let roleEntries;
    try {
      roleEntries = fs.readdirSync(roleDir, { withFileTypes: true });
    } catch (error) {
      errors.push(`agent-traps/${role} — cannot read directory: ${error.message}`);
      continue;
    }
    for (const fileEntry of roleEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.md')) continue;
      const stem = fileEntry.name.slice(0, -3);
      const relPath = `agent-traps/${role}/${fileEntry.name}`;
      if (isUnsafeId(stem)) {
        errors.push(`${relPath} — unsafe trap-sheet stem`);
        continue;
      }
      readTextFile(root, relPath, errors);
      sheets.push({ role, stem, relPath });
    }
  }

  const agentContents = new Map();
  for (const role of roles) {
    const agentRel = `agents/${role}.md`;
    const agentPath = path.join(root, 'agents', `${role}.md`);
    if (!fs.existsSync(agentPath)) {
      errors.push(`agent-traps/${role}/ — missing calling agent file ${agentRel}`);
      continue;
    }
    const content = readTextFile(root, agentRel, errors);
    if (content === null) continue;
    agentContents.set(role, content);
    if (!content.includes('trap-sheet-loader.md') && !content.includes(`agent-traps/${role}/`)) {
      errors.push(`${agentRel} — references neither trap-sheet-loader.md nor agent-traps/${role}/`);
    }
  }

  if (sheets.length === 0) return errors;

  const loaderPath = path.join(root, ...LOADER_REL.split('/'));
  let mapRows = new Map();
  if (!fs.existsSync(loaderPath)) {
    errors.push(`${LOADER_REL} — missing trap-sheet loader file`);
  } else {
    const loaderContent = readTextFile(root, LOADER_REL, errors);
    if (loaderContent !== null) {
      mapRows = parseLoaderMap(loaderContent, errors);
    }
  }

  const catalogModules = loadCatalogModules(root, errors);
  const existingStems = new Set(sheets.map((sheet) => sheet.stem));
  const mappedStems = new Set();

  for (const [moduleId, sheetIds] of mapRows.entries()) {
    if (catalogModules !== null && !catalogModules.has(moduleId)) {
      errors.push(`${LOADER_REL} — unknown module id '${moduleId}' not found in ${CATALOG_REL}`);
    }
    for (const sheetId of sheetIds) {
      mappedStems.add(sheetId);
      if (!existingStems.has(sheetId)) {
        errors.push(`${LOADER_REL} — sheet id '${sheetId}' (for module '${moduleId}') has no agent-traps/*/${sheetId}.md file`);
      }
    }
  }

  if (catalogModules !== null) {
    for (const [moduleId, stackId] of catalogModules.entries()) {
      if (!existingStems.has(stackId)) continue;
      const sheetIds = mapRows.get(moduleId);
      if (!sheetIds || !sheetIds.includes(stackId)) {
        errors.push(`${LOADER_REL} — catalog module '${moduleId}' (stack '${stackId}') has no map table row listing '${stackId}'`);
      }
    }
  }

  for (const sheet of sheets) {
    const agentContent = agentContents.get(sheet.role);
    const hasDirectRef = typeof agentContent === 'string' && agentContent.includes(sheet.relPath);
    if (!mappedStems.has(sheet.stem) && !hasDirectRef) {
      errors.push(`${sheet.relPath} — unreachable trap sheet: stem '${sheet.stem}' is not in the loader map table and agents/${sheet.role}.md does not reference ${sheet.relPath}`);
    }
  }

  const inventorySources = loadInventorySources(root, errors);
  if (inventorySources !== null) {
    const missingByRole = new Map();
    for (const sheet of sheets) {
      if (inventorySources.has(sheet.relPath)) continue;
      missingByRole.set(sheet.role, (missingByRole.get(sheet.role) || 0) + 1);
      if (!Object.prototype.hasOwnProperty.call(exemptions, sheet.role)) {
        errors.push(`${sheet.relPath} — missing from ${INVENTORY_REL} supporting_assets (source or canonical_source) and role '${sheet.role}' is not exempt`);
      }
    }
    for (const role of Object.keys(exemptions).sort()) {
      if (!missingByRole.get(role)) {
        errors.push(`agent-traps/${role}/ — all sheets are already in ${INVENTORY_REL}; remove stale exemption for '${role}'`);
      }
    }
  }

  return errors;
}

module.exports = {
  INVENTORY_EXEMPTIONS,
  collectTrapSheetErrors,
};
