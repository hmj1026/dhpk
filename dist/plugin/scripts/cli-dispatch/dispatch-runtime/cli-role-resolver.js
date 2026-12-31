'use strict';

const crypto = require('node:crypto');
const { agentForAlias, retirementGuidance } = require('../../lib/dispatch-contract');
const { resolveRoleConfig } = require('../../lib/dispatch-config');
const { ALIASES, CLIS, ROLES } = require('../../lib/cli-registry');

const CANONICAL_ROLES = Object.freeze({
  planner: Object.freeze({ authority: 'read-only' }),
  reasoner: Object.freeze({ authority: 'read-only' }),
  worker: Object.freeze({ authority: 'workspace-write' }),
  reviewer: Object.freeze({ authority: 'read-only' }),
});

const targetAgents = (clis) => clis.map((cli) => CLIS[cli].target_agent);

const digest = (fields) => crypto.createHash('sha256')
  .update(JSON.stringify(fields, Object.keys(fields).sort()))
  .digest('hex');

const hasOwn = (table, key) => Object.prototype.hasOwnProperty.call(table, key);

const blocked = (reason) => Object.freeze({ status: 'BLOCKED', reason });

function createSessionDiagnostics(emit = () => {}) {
  let emitted = false;
  return Object.freeze({
    deprecatedAlias(requestedRole, effectiveRole) {
      if (emitted) return;
      emitted = true;
      emit(`deprecated role alias ${requestedRole}; use ${effectiveRole}`);
    },
  });
}

function resolveRole({ requestedRole, mode, provider, diagnostics } = {}) {
  if (typeof requestedRole !== 'string' || !requestedRole) return blocked('requested role is required');
  const retired = retirementGuidance(requestedRole);
  if (retired) return blocked(retired);

  const alias = hasOwn(ALIASES, requestedRole) ? ALIASES[requestedRole] : null;
  const effectiveRole = alias ? alias.role : requestedRole;
  const cliRole = hasOwn(ROLES, effectiveRole) ? ROLES[effectiveRole] : null;
  if (!cliRole && !hasOwn(CANONICAL_ROLES, effectiveRole)) return blocked(`unknown role: ${requestedRole}`);
  const canonicalRole = cliRole ? cliRole.role : effectiveRole;
  const deprecatedAlias = alias !== null;
  let compatibilitySource = cliRole ? 'legacy-provider-role' : 'canonical-role';
  if (deprecatedAlias) compatibilitySource = 'legacy-role-alias';

  const { authority } = cliRole || CANONICAL_ROLES[canonicalRole];
  if (mode !== 'read-only' && mode !== 'workspace-write') return blocked('mode is required and must be explicit');
  if (authority !== mode) return blocked(`role ${requestedRole} contradicts mode ${mode}`);

  const normalizedProvider = provider === undefined ? undefined : agentForAlias(provider);
  if (provider !== undefined && !normalizedProvider) return blocked(`unknown provider: ${provider}`);
  // An alias pins its CLI; a CLI role permits its CLIs; a canonical Role takes any.
  const permitted = cliRole && targetAgents(alias ? [alias.cli] : cliRole.clis);
  if (permitted && normalizedProvider !== undefined && !permitted.includes(normalizedProvider)) {
    return blocked(`role ${requestedRole} is not bound to provider ${provider}`);
  }
  const providerConstraint = permitted && permitted.length === 1 ? permitted[0] : normalizedProvider;

  const fields = {
    requested_role: requestedRole,
    effective_role: effectiveRole,
    authority,
    source_id: 'dhpk.cli-role-resolver',
  };
  const roleContract = Object.freeze({
    schema: 'dhpk.role-contract.v1',
    ...fields,
    evidence_sha256: digest(fields),
  });
  if (deprecatedAlias && diagnostics && typeof diagnostics.deprecatedAlias === 'function') {
    diagnostics.deprecatedAlias(requestedRole, effectiveRole);
  }
  return Object.freeze({
    status: 'RESOLVED', requested_role: requestedRole, effective_role: effectiveRole,
    canonical_role: canonicalRole,
    provider_constraint: providerConstraint || null,
    compatibility_source: compatibilitySource,
    deprecation_evidence: deprecatedAlias ? `deprecated role alias: ${requestedRole}` : null,
    deprecated_alias: deprecatedAlias, role_contract: roleContract,
  });
}

// Model, effort, and timeout come from the dispatch-config reader; removed keys are never read.
/** @param {{ effectiveRole?: string, config?: object, provider?: string, scopes?: readonly string[] }} [options] */
function resolveConfig({ effectiveRole, config = {}, provider, scopes } = {}) {
  return resolveRoleConfig({ role: effectiveRole, config, provider, scopes });
}

function resolvePublication({ role, target, capabilities = [] } = {}) {
  if (![ROLES, ALIASES, CANONICAL_ROLES].some((table) => hasOwn(table, role))) return Object.freeze({ status: 'UNAVAILABLE', reason: `unknown role: ${role}` });
  const effectiveRole = hasOwn(ALIASES, role) ? ALIASES[role].role : role;
  if (effectiveRole === 'cli-reviewer' && target === 'codex-native' && !capabilities.includes('codex-native-read-only-reviewer')) {
    return Object.freeze({ status: 'UNAVAILABLE', reason: 'missing capability: codex-native-read-only-reviewer' });
  }
  if (target !== 'shared-runner' && target !== 'codex-native') return Object.freeze({ status: 'UNAVAILABLE', reason: `unknown publication target: ${target}` });
  return Object.freeze({ status: 'AVAILABLE', role });
}

module.exports = Object.freeze({
  createSessionDiagnostics, resolveConfig, resolvePublication, resolveRole,
});
