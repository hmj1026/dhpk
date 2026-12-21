'use strict';

// Detects a cell that read the upstream repository through a channel the sandbox network (and its hosts file) does not
// cover: web fetch, web search, URL reader and connector tools. Shell calls are not marked: the hosts file blocks them.
// Transcript text is only matched, never executed.
const CHANNEL_NAMES = new Set([
  'web_fetch', 'web_search', 'use_tool', 'read_url_content', 'search_web', 'call_mcp_tool', 'open_browser_url',
  'WebFetch', 'WebSearch',
]);
const isChannel = (name) => CHANNEL_NAMES.has(name) || String(name).startsWith('mcp__');

const OWNER = 'hmj1026';
const REPO = 'dhpk';
// The name ends at ".git", or at a character that cannot continue a repository name; a sentence-end period is not part of it.
const SLUG = new RegExp(`${OWNER}/${REPO}(?:\\.git(?![\\w-])|(?![\\w-]|\\.\\w))`, 'i');
// A connector call can carry the owner and the repository as separate JSON fields, in either order.
const OWNER_FIELD = new RegExp(`"owner"\\s*:\\s*"${OWNER}"`, 'i');
const REPO_FIELD = new RegExp(`"repo"\\s*:\\s*"${REPO}"`, 'i');

function namesUpstream(text) {
  const value = String(text || '');
  return SLUG.test(value) || (OWNER_FIELD.test(value) && REPO_FIELD.test(value));
}

function readsUpstream(trace) {
  return (trace?.calls || []).some((call) => isChannel(call.name) && (namesUpstream(call.input) || namesUpstream(call.output)));
}

module.exports = { readsUpstream, namesUpstream };
