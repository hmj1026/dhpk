'use strict';

// The `grok` status surface (#2543): what Grok Build itself says it loaded.
// dhpk asks the client and reads the manifests at the path that the client
// reports; it holds no path of a Grok directory and it writes nothing. The
// client that it starts writes its own log and cache.

const fs = require('node:fs');
const path = require('node:path');
const { runSafeProbe } = require('./host-observation');
const { NATIVE_HOSTS } = require('./native-hosts');
const { redactSensitiveText } = require('./redaction');
const planBoundary = require('./plan-boundary-envelope');

const SURFACE = 'grok';
const PLUGIN_NAME = 'dhpk';
const PROBE_TIMEOUT_MS = 30000;
// `inspect` lists every skill, so its answer grows with the installation.
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_TEXT = 300;

// The command texts of Grok Build. The update and the uninstall of the plugin
// are those of its row in the native Host registry.
const ROW = NATIVE_HOSTS[SURFACE];
const GROK_COMMANDS = Object.freeze({
  inspect: 'grok inspect',
  list: 'grok plugin list --json',
  update: ROW.update[0],
  enable: 'grok plugin enable dhpk',
  remove: ROW.remove[0],
});

const GROK_REFUSAL = 'dhpk-install has only `status` for Grok Build. Grok Build manages its plugins itself: '
  + `\`${GROK_COMMANDS.update}\`, \`${GROK_COMMANDS.remove}\`; `
  + `\`${GROK_COMMANDS.inspect}\` shows what it loads.`;

// Text from the client or from a manifest, made safe to print.
function clean(value) {
  const text = String(value ?? '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .trim();
  return redactSensitiveText(text, { maxLength: MAX_TEXT });
}

// A reason why the surface cannot be reported.
class Unavailable extends Error {}

function ask(args, { projectRoot, env, spawn, timeoutMs }) {
  const command = `grok ${args.join(' ')}`;
  const result = runSafeProbe('grok', args, {
    cwd: projectRoot, env, spawn, timeoutMs, maxBuffer: MAX_ANSWER_BYTES, reapGroup: 'always',
  });
  if (result.error?.code === 'ENOENT') throw new Unavailable('grok was not found on PATH.');
  if (result.error?.code === 'CLI_VERSION_MANAGER_SHIM') {
    throw new Unavailable(`\`${command}\` was not run (host-cli-version-manager-shim): ${result.error.message}.`);
  }
  if (result.error?.code === 'EACCES' && result.exitCode === null) {
    throw new Unavailable('grok resolves inside the project or cannot be executed, so it was not run.');
  }
  if (result.timedOut) throw new Unavailable(`\`${command}\` timed out after ${result.durationMs} ms.`);
  if (result.outputLimited) throw new Unavailable(`The answer of \`${command}\` is larger than ${MAX_ANSWER_BYTES} bytes.`);
  if (result.error || result.exitCode !== 0 || result.reapFailed) {
    const detail = clean(result.stderrTail || result.stdoutTail || result.error?.message);
    throw new Unavailable(`\`${command}\` failed (exit ${result.exitCode ?? 'none'}): ${detail}`);
  }
  return String(result.stdout);
}

function askJson(args, options) {
  const text = ask(args, options);
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Unavailable(`The answer of \`grok ${args.join(' ')}\` is not JSON.`);
  }
}

function clientVersion(options) {
  const match = /^grok (\d+\.\d+\.\d+)/.exec(ask(['--version'], options));
  if (!match) throw new Unavailable('The `grok` on PATH is not Grok Build: `grok --version` names another product.');
  return match[1];
}

function requireField(valid, field) {
  if (!valid) throw new Unavailable(`The answer of \`grok inspect --json\` has no usable field "${field}".`);
}

// The dhpk entry of `plugins`, or null, and the number of registered agents.
function loadedPlugin(options) {
  const payload = askJson(['inspect', '--json'], options);
  requireField(Array.isArray(payload?.plugins), 'plugins');
  requireField(Array.isArray(payload.agents), 'agents');
  const plugin = payload.plugins.find((item) => item?.name === PLUGIN_NAME) || null;
  if (plugin) {
    requireField(typeof plugin.enabled === 'boolean', 'plugins[].enabled');
    requireField(typeof plugin.trusted === 'boolean', 'plugins[].trusted');
    requireField(typeof plugin.path === 'string' && path.isAbsolute(plugin.path), 'plugins[].path');
  }
  const names = payload.agents
    .map((item) => item?.name)
    .filter((name) => typeof name === 'string' && name.startsWith(`${PLUGIN_NAME}:`));
  return { plugin, registered: new Set(names).size };
}

// A manifest of the installed package, or null when the file is not there.
function readManifest(pluginPath, directory) {
  const file = path.join(pluginPath, directory, 'plugin.json');
  const unreadable = () => new Unavailable(`The manifest ${clean(file)} cannot be read.`);
  let data;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw unreadable();
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw unreadable();
  }
  if (!data || typeof data !== 'object') throw unreadable();
  return data;
}

// The version and the agent count that the installed package declares. A
// package from before the Grok manifest has its version in the Claude one.
function packageFacts(pluginPath) {
  const grok = readManifest(pluginPath, '.grok-plugin');
  const claude = readManifest(pluginPath, '.claude-plugin');
  if (!claude) throw new Unavailable(`The package at ${clean(pluginPath)} has no .claude-plugin/plugin.json.`);
  if (!Array.isArray(claude.agents)) {
    throw new Unavailable(`The Claude manifest at ${clean(pluginPath)} has no list "agents".`);
  }
  const { version } = grok || claude;
  if (typeof version !== 'string' || !version) {
    throw new Unavailable(`The manifest at ${clean(pluginPath)} has no "version".`);
  }
  return { version: clean(version), expected: claude.agents.length };
}

// The steps of a copy that Grok Build installed, where an update does not repair.
// `grok plugin` has no command that grants trust.
const GROK_OWNED_STEPS = Object.freeze({
  PLUGIN_DISABLED: planBoundary.remediation('native-route', 'Enable the dhpk plugin of Grok Build.',
    { command: GROK_COMMANDS.enable }),
  PLUGIN_UNTRUSTED: planBoundary.remediation('manual-inspection',
    'Check the dhpk plugin in the `/plugins` interface of Grok Build. The user guide of the client grants trust '
    + 'by installing the plugin again with `--trust`. See docs/platform-installation.md#grok-build.'),
});

// Who updates the loaded copy: Grok Build when it lists the plugin as its own.
// `codeSteps` holds the findings for which `nextStep` is not the step.
function ownerSteps(projectRoot, options) {
  let listed;
  try {
    listed = askJson(['plugin', 'list', '--json'], options);
    if (!Array.isArray(listed)) throw new Unavailable(`The answer of \`${GROK_COMMANDS.list}\` is not a list.`);
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    return {
      nextStep: planBoundary.remediation('manual-inspection',
        `dhpk could not ask which plugins Grok Build installed. ${error.message}`, { command: GROK_COMMANDS.list }),
    };
  }
  if (listed.some((item) => item?.name === PLUGIN_NAME)) {
    return {
      nextStep: planBoundary.remediation('native-route', 'Update the dhpk plugin of Grok Build.',
        { command: GROK_COMMANDS.update }),
      codeSteps: GROK_OWNED_STEPS,
    };
  }
  return {
    nextStep: planBoundary.remediation('manual-inspection',
      'Grok Build did not install this copy; it loads the plugin of Claude Code. Check and update it there.',
      { command: `dhpk-install claude status --project-root ${planBoundary.shellWord(projectRoot)}` }),
    loadsClaudeCopy: true,
  };
}

function driftDiagnostics({ plugin, facts, registered, sourceVersion }) {
  const at = clean(plugin.path);
  const base = { surface: SURFACE, scope: 'user', severity: 'drift', affectedPaths: [at] };
  const found = [];
  if (!plugin.enabled) {
    found.push({
      ...base,
      code: 'PLUGIN_DISABLED',
      message: `Grok Build has the dhpk plugin at ${at} disabled.`,
    });
  }
  if (!plugin.trusted) {
    found.push({
      ...base,
      code: 'PLUGIN_UNTRUSTED',
      message: `Grok Build does not trust the dhpk plugin at ${at}.`,
    });
  }
  if (sourceVersion && facts.version !== sourceVersion) {
    found.push({
      ...base,
      code: 'VERSION_DRIFT',
      message: `Grok Build loads dhpk ${facts.version} from ${at}; the source version is ${sourceVersion}.`,
    });
  }
  if (registered < facts.expected) {
    found.push({
      ...base,
      code: 'AGENTS_MISSING',
      message: `Grok Build registered ${registered} of ${facts.expected} dhpk agents from ${at}.`,
    });
  }
  return found;
}

function baseReport({ sourceVersion, sourceCommitSha }) {
  return {
    surface: SURFACE,
    source: { version: sourceVersion, commitSha: sourceCommitSha },
    client: null,
    agents: null,
    nextStep: null,
    scopes: {},
    effectivePaths: [],
    caches: [],
    boundaryBlockers: [],
    collisions: [],
    diagnostics: [],
    remediation: [],
  };
}

function unavailableReport(input, reason) {
  return {
    ...baseReport(input),
    state: 'UNAVAILABLE',
    installed: null,
    enabled: null,
    reason,
    diagnostics: [{
      surface: SURFACE,
      scope: 'user',
      code: 'GROK_UNAVAILABLE',
      severity: 'warning',
      message: reason,
    }],
  };
}

function observedReport(input, options) {
  const { projectRoot, sourceVersion } = input;
  const client = { version: clientVersion(options) };
  const { plugin, registered } = loadedPlugin(options);
  if (!plugin) {
    return { ...baseReport(input), client, state: 'ABSENT', installed: false, enabled: null };
  }
  const facts = packageFacts(plugin.path);
  const diagnostics = driftDiagnostics({ plugin, facts, registered, sourceVersion });
  const scope = plugin.scope === 'project' ? 'project' : 'user';
  return {
    ...baseReport(input),
    client,
    state: diagnostics.length > 0 ? 'DRIFT' : 'CURRENT',
    installed: true,
    enabled: plugin.enabled,
    agents: { registered, expected: facts.expected },
    ...ownerSteps(projectRoot, options),
    scopes: {
      [scope]: {
        installed: true,
        installedVersion: facts.version,
        sourceVersion,
        resolvedPath: clean(plugin.path),
        enabled: plugin.enabled,
        trusted: plugin.trusted,
      },
    },
    diagnostics,
  };
}

function inspectGrokSurface({
  projectRoot, env, sourceVersion, sourceCommitSha, offline = false, spawn, timeoutMs = PROBE_TIMEOUT_MS,
}) {
  const input = { projectRoot, sourceVersion, sourceCommitSha };
  if (offline) return unavailableReport(input, '--offline starts no client, so Grok Build was not asked.');
  try {
    return observedReport(input, { projectRoot, env, spawn, timeoutMs });
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    return unavailableReport(input, error.message);
  }
}

module.exports = { GROK_REFUSAL, inspectGrokSurface };
