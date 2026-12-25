'use strict';

// Single command boundary for distribution operations. The surface library owns
// selection and rendering; this facade owns argument validation and the refusal
// of the retired surfaces.

const { ROUTES, nativeRemediation } = require('./retired-install-routes');
const { NATIVE_HOSTS } = require('./native-hosts');

const OPERATIONS = Object.freeze(['generate', 'validate', 'verify']);
const SURFACES = Object.freeze(['openai-submission']);
// Retired package surface -> the install route that holds its native steps.
const RETIRED_SURFACE_ROUTES = Object.freeze({
  'agent-plugin': 'agent-plugin',
  'cursor-plugin': 'cursor',
  'agy-plugin': 'agy-plugin',
});

const DISTRIBUTION_OPTIONS_HELP = 'options: --output <dir> --version <version> --manifest <path> --json --help';
function helpFor({ surface = null, operation = null } = {}) {
  if (!surface) {
    return [
      'usage: dhpk distribution <surface> <operation> [options]',
      `surfaces: ${SURFACES.join(' | ')}`,
      `operations: ${OPERATIONS.join(' | ')}`,
      DISTRIBUTION_OPTIONS_HELP,
      '',
    ].join('\n');
  }
  if (!operation) {
    return [
      `usage: dhpk distribution ${surface} <operation> [options]`,
      `operations: ${OPERATIONS.join(' | ')}`,
      DISTRIBUTION_OPTIONS_HELP,
      '',
    ].join('\n');
  }
  return [
    `usage: dhpk distribution ${surface} ${operation} [options]`,
    DISTRIBUTION_OPTIONS_HELP,
    '',
  ].join('\n');
}

// The refusal of a retired surface named by `words`, or null.
function retiredSurfaceRefusal(words) {
  const surface = words[0] === 'build' ? words[1] : words[0];
  if (surface === 'codex-native') {
    return {
      ok: false,
      status: 64,
      error: `codex-native was retired by ADR-0045; Codex installs dhpk from dist/plugin (${NATIVE_HOSTS.codex.install[1]})`,
    };
  }
  if (!Object.hasOwn(RETIRED_SURFACE_ROUTES, surface)) return null;
  const route = RETIRED_SURFACE_ROUTES[surface];
  const steps = nativeRemediation(route);
  const commands = steps.map((item) => item.command).filter(Boolean).join('; ');
  // A Host without a supported native route has a step without a command.
  const next = commands ? `; ${ROUTES[route].hostName} installs dhpk from dist/plugin (${commands})` : `. ${steps[0].summary}`;
  return {
    ok: false,
    status: 64,
    error: `${surface} was retired by ADR-0045${next}`,
  };
}

const VALUE_OPTION_HANDLERS = {
  '--manifest': (options, value) => { options.manifest = value; },
  '--output': (options, value) => { options.output = value; },
  '--version': (options, value) => { options.version = value; },
  '--skill': (options, value) => { options.skillIds.push(value); },
  '--standalone': (options, value) => { if (!options.standaloneSkillIds.includes(value)) options.standaloneSkillIds.push(value); },
};

function missingValueError(optionName) {
  return optionName === '--manifest' ? 'a manifest option value is required' : 'an option value is required';
}

function validateDistributionOptions({ surface = null, options }) {
  if (surface === 'openai-submission') {
    if (options.skillIds.length || options.standaloneSkillIds.length) {
      return { ok: false, status: 64, error: 'OpenAI submission requires the complete public catalog; partial selectors are forbidden' };
    }
  } else if (options.manifest) {
    return { ok: false, status: 64, error: '--manifest is only supported for openai-submission' };
  }
  if (options.standaloneSkillIds.length > 0 && options.skillIds.length > 0) {
    return { ok: false, status: 64, error: '--standalone cannot be combined with --skill' };
  }
  return null;
}

function parseRequest(argv = []) {
  const refusal = retiredSurfaceRefusal(argv);
  if (refusal) return refusal;
  const positional = [];
  let help = false;
  const options = { json: false, output: null, version: null, manifest: null, skillIds: [], standaloneSkillIds: [] };
  if (argv.length === 0) {
    return {
      ok: true,
      help: true,
      surface: null,
      operation: null,
      options: Object.freeze({
        ...options,
        skillIds: Object.freeze([]),
        standaloneSkillIds: Object.freeze([]),
      }),
    };
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--profile' || arg.startsWith('--profile=')) {
      return { ok: false, status: 64, error: '--profile is no longer supported; the common collection is selected automatically' };
    } else {
      const equalsIndex = arg.indexOf('=');
      const optionName = equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
      const handler = VALUE_OPTION_HANDLERS[optionName];
      if (handler) {
        const value = equalsIndex === -1 ? argv[++index] : arg.slice(equalsIndex + 1);
        if (!value || value.startsWith('--') || value === '-h') {
          return { ok: false, status: 64, error: missingValueError(optionName) };
        }
        handler(options, value);
      } else if (arg.startsWith('-')) {
        return { ok: false, status: 64, error: `unknown option '${arg}'` };
      } else {
        positional.push(arg);
      }
    }
  }
  const frozenOptions = Object.freeze({
    ...options,
    skillIds: Object.freeze(options.skillIds.slice()),
    standaloneSkillIds: Object.freeze(options.standaloneSkillIds.slice()),
  });
  // A retired surface can also follow a leading option.
  const lateRefusal = retiredSurfaceRefusal(positional);
  if (lateRefusal) return lateRefusal;
  if (positional[0] === 'build') {
    return { ok: false, status: 64, error: 'build is removed (ADR-0045); openai-submission uses generate' };
  }
  if (help && positional.length <= 1) {
    const surface = positional[0] || null;
    if (surface && !SURFACES.includes(surface)) return { ok: false, status: 64, error: `unknown surface '${surface}'` };
    const optionError = validateDistributionOptions({ surface, options: frozenOptions });
    if (optionError) return optionError;
    return { ok: true, help: true, surface, operation: null, options: frozenOptions };
  }
  const [surface, operation] = positional;
  if (!SURFACES.includes(surface)) return { ok: false, status: 64, error: `unknown surface '${surface || ''}'` };
  if (!OPERATIONS.includes(operation)) return { ok: false, status: 64, error: `unknown operation '${operation || ''}'` };
  if (positional.length !== 2) return { ok: false, status: 64, error: `usage: dhpk distribution <surface> <${OPERATIONS.join('|')}> [--output <dir>] [--version <version>] [--json]` };
  const optionError = validateDistributionOptions({ surface, options: frozenOptions });
  if (optionError) return optionError;
  return {
    ok: true,
    ...(help ? { help: true } : {}),
    surface,
    operation,
    options: frozenOptions,
  };
}

/** @returns {{ok: boolean, status?: number, error?: string, help?: any, payload?: any}} */
function execute(argv, root) {
  const request = parseRequest(argv);
  if (!request.ok) return request;
  if (request.help) return { ok: true, status: 0, help: helpFor(request) };
  try {
    return require('./openai-submission-command').executeOpenaiSubmission(request, root);
  } catch (error) {
    return { ok: false, status: 1, error: error.message };
  }
}

module.exports = { SURFACES, parseRequest, helpFor, execute };
