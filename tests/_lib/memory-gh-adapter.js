'use strict';

// In-memory stand-in for ghAdapter() in scripts/lib/ci-evidence.js.
function memoryAdapter({ json = {}, bytes = {} } = {}) {
  const read = (table, endpoint) => {
    if (!Object.hasOwn(table, endpoint)) throw new Error(`gh command failed: api ${endpoint}`);
    if (table[endpoint] instanceof Error) throw table[endpoint];
    return table[endpoint];
  };
  return { json: (endpoint) => read(json, endpoint), bytes: (endpoint) => read(bytes, endpoint) };
}

module.exports = { memoryAdapter };
