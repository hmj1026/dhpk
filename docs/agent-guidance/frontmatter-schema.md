# Frontmatter Schema

Authoritative schema rules are mechanically enforced by `scripts/ci/validate-agents.js` (including rejection of plugin-ignored keys `hooks`, `mcpServers`, `permissionMode`), `scripts/ci/validate-skills.js`, and `scripts/ci/validate-invocation-policy.js`.

Official upstream references:
- Subagents: https://docs.claude.com/en/docs/claude-code/sub-agents
- Skills: https://docs.claude.com/en/docs/claude-code/skills
- Plugins: https://docs.claude.com/en/docs/claude-code/plugins
