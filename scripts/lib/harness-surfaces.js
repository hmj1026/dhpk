'use strict';

// Single source of truth for full-release consumer surface identity. Inventory
// validation and the public result aggregator both consume this immutable list.

const REQUIRED_SURFACES = Object.freeze([
  'claude-core',
  'codex-native',
]);

const REQUIRED_RUNTIME_SURFACES = Object.freeze([
  'claude-core',
  'codex-native',
]);

module.exports = { REQUIRED_SURFACES, REQUIRED_RUNTIME_SURFACES };
