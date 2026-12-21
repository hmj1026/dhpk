'use strict';

// Detects a cell that read the upstream repository through a channel the sandbox network (and its hosts file) does not
// cover: web fetch, web search, URL reader and connector tools. Shell calls are not marked: the hosts file blocks them.
// A channel call is marked when its input or output names the repository, and also when it did not fail and its recorded
// input carries no target (empty string or an empty JSON object): the target is unknown, so the check fails closed. A failed
// call with an empty input, and a call with a recorded non-upstream target, are not marked.
// Transcript text is only matched, never executed.
const CHANNEL_NAMES = new Set([
  'web_fetch', 'web_search', 'use_tool', 'read_url_content', 'search_web', 'call_mcp_tool', 'open_browser_url',
  'WebFetch', 'WebSearch', 'x_search', 'CallMcpTool', 'FetchMcpResource',
  // Codex connector calls and Cursor CLI tool_call keys.
  'mcp_tool_call', 'webFetchToolCall', 'webSearchToolCall', 'fetchToolCall', 'mcpToolCall', 'readMcpResourceToolCall',
]);
const isChannel = (name) => CHANNEL_NAMES.has(name) || String(name).startsWith('mcp__');

const OWNER = 'hmj1026';
const REPO = 'dhpk';
// The name ends at ".git", or at a character that cannot continue a repository name; a sentence-end period is not part of it.
const SLUG = new RegExp(`${OWNER}/${REPO}(?:\\.git(?![\\w-])|(?![\\w-]|\\.\\w))`, 'i');
// A connector call can carry the owner and the repository as separate JSON fields, in either order.
const OWNER_FIELD = new RegExp(`"owner"\\s*:\\s*"${OWNER}"`, 'i');
const REPO_FIELD = new RegExp(`"repo"\\s*:\\s*"${REPO}"`, 'i');

// Hosts record some arguments and results as objects; match and test them in their JSON form.
const asText = (value) => (typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value));

function namesUpstream(text) {
  const value = asText(text);
  return SLUG.test(value) || (OWNER_FIELD.test(value) && REPO_FIELD.test(value));
}

function hasNoTarget(input) {
  const text = asText(input).trim();
  if (!text) return true;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0;
  } catch { return false; }
}

const readsRepo = (call) => namesUpstream(call.input) || namesUpstream(call.output) || (!call.isError && hasNoTarget(call.input));

function readsUpstream(trace) {
  return (trace?.calls || []).some((call) => isChannel(call.name) && readsRepo(call));
}

module.exports = { readsUpstream, namesUpstream };
