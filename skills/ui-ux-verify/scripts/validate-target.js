'use strict';

const FORBIDDEN_URL_CHARACTERS = new Set([
  ';', '|', '&', '$', '`', '(', ')', '<', '>', '"', "'", '\\',
]);

function blocked(reason) {
  return { status: 'BLOCKED', reason };
}

function validateTarget({ url, allowHosts = [], slugs = [] } = {}) {
  if (typeof url !== 'string') return blocked('usage: --url is required');

  // Check raw input before WHATWG URL parsing normalizes it or decodes escapes.
  if (Array.from(url).some((character) => (
    FORBIDDEN_URL_CHARACTERS.has(character) || /\s/u.test(character)
  ))) {
    return blocked('url_forbidden_character');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (_error) {
    return blocked('url_parse');
  }

  if (parsedUrl.protocol !== 'https:') return blocked('url_scheme');
  if (!parsedUrl.host) return blocked('url_host_required');

  if (!Array.isArray(allowHosts) || !Array.isArray(slugs)) {
    return blocked('usage: allowHosts and slugs must be arrays');
  }

  if (allowHosts.length > 0) {
    const host = parsedUrl.host.toLowerCase();
    if (!allowHosts.some((allowedHost) => (
      typeof allowedHost === 'string' && allowedHost.toLowerCase() === host
    ))) {
      return blocked('url_host_not_allowed');
    }
  }

  for (const slug of slugs) {
    if (typeof slug !== 'string') return blocked('slug_pattern');
    if (slug.length === 0) return blocked('slug_empty');
    if (slug.includes('/')) return blocked('slug_path_separator');
    if (slug === '.' || slug === '..') return blocked('slug_dot_component');
    if (!/^[a-zA-Z0-9_-]+$/.test(slug)) return blocked('slug_pattern');
  }

  return {
    status: 'PASS',
    url,
    slugs,
    host_policy: allowHosts.length > 0 ? 'allow-list' : 'none',
  };
}

function parseArguments(args) {
  let parsed = { allowHosts: [], slugs: [] };
  let urlProvided = false;

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (!['--url', '--allow-host', '--slug'].includes(option)) {
      return { error: `usage: unknown option ${option}` };
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      return { error: `usage: ${option} requires a value` };
    }

    if (option === '--url') {
      if (urlProvided) return { error: 'usage: --url may be provided once' };
      parsed = { ...parsed, url: value };
      urlProvided = true;
    } else if (option === '--allow-host') {
      if (value.length === 0) return { error: 'usage: --allow-host requires a non-empty host' };
      parsed = { ...parsed, allowHosts: [...parsed.allowHosts, value] };
    } else {
      parsed = { ...parsed, slugs: [...parsed.slugs, value] };
    }
    index += 1;
  }

  if (!urlProvided) return { error: 'usage: --url is required' };
  return { value: parsed };
}

function main(args) {
  const parsed = parseArguments(args);
  if (parsed.error) {
    console.log(JSON.stringify(blocked(parsed.error)));
    process.exitCode = 2;
    return;
  }

  const result = validateTarget(parsed.value);
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'PASS' ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { validateTarget };
