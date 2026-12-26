'use strict';

// Recovery entry of the Shared Project Projection, above the Publisher.
const { recoverAgentsSkillsProjection } = require('./project-agent-projection-publisher');

// Explicit recovery (ADR-0033). A journal a 0.72/0.73 installer left held, or
// any other format this release does not read, blocks without changing files
// and names the release line that can recover it.
function recoverSharedProjection({ projectRoot } = {}) {
  if (!projectRoot) throw new Error('projectRoot is required');
  try {
    const recovered = recoverAgentsSkillsProjection({ projectRoot });
    return { ok: true, state: recovered.recovered ? 'RECOVERED' : 'ABSENT' };
  } catch (error) {
    const code = error.projectionCode || 'RECOVERY_FAILED';
    return { ok: false, state: 'BLOCKED', code, message: error.message };
  }
}

module.exports = { recoverSharedProjection };
