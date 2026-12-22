# Stack Trap-Sheet Loader

Shared procedure for loading stack-specific traps on demand, referenced by generic (stack-neutral) agents. Keeps each agent body free of the detection boilerplate; only the agent's `<agent-name>` in the locator path and any agent-specific manifest/stack-id exceptions differ per caller.

1. **Active stacks**: read `$DHPK_ACTIVE_MODULES` (comma list) if set; it takes precedence over everything else. Otherwise, detect only from PROJECT-ROOT manifests/files via Bash — a root `package.json` emits the generic `js` signal; a `vue` key present in its `dependencies`, `devDependencies`, or `peerDependencies` additionally emits `vue`; `next` and `react` keys remain covered by generic `js` and are not separately inferred because versioned Next/React modules are explicitly configured. A root `composer.json` or PHP files directly under the repository root (`./*.php`) emits `php`; `*.xcodeproj` / `Package.swift` emits `swift`; `pyproject.toml` emits `python`. Detection MUST NOT recurse into `node_modules/`, `vendor/`, or other vendored trees. SessionStart's configured/versioned-module activation (`scripts/hooks/session-start.sh`) is a separate, unrelated mechanism and is unchanged by this fallback contract.
2. Translate each module id from `$DHPK_ACTIVE_MODULES` through the module-id to sheet-id map below before lookup; an id absent from the table is looked up unchanged. For each resulting stack or sheet id `S`, Read `${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/agent-traps/<agent-name>/<S>.md` if it exists and apply those traps; ignore stacks with no sheet. (Locator: `find "${CLAUDE_PLUGIN_ROOT}/com.anthropic.claude-code/agent-traps/<agent-name>" -name '<S>.md'`.)

Callers that need extra agent-specific manifest signals or module-id remapping beyond the above (e.g. a `fastapi` dependency, `vue-2`→`vue`, or a `frontend`/`ios` stack-id consolidation for perf sheets) document that exception inline in their own "Stack trap sheet" section rather than here — those remain agent-specific exceptions, not part of the shared fallback shape.

Stack sheets are conditional evidence, not a universal pattern library. A
matching sheet may add checks for the detected framework or engine; it must not
turn an example from another stack into a requirement. When the required child
dispatch capability is unavailable, the owning role reports an escalation and
the unresolved outcome rather than inventing a delegate or silently changing
authority.

## Files of the dhpk-stacks plugin

`dhpk-stacks:<path>` names a file of the separate `dhpk-stacks` plugin. In Claude
Code, its root is the `installPath` of `dhpk-stacks@dhpk` in
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json`. In a dhpk
source checkout, it is the repository root. When the plugin is not installed, or
the Host is not Claude Code, skip the file, continue with the project's own
evidence, and say once which file you skipped.

## Module-id to sheet-id map

| Module id | Sheet ids |
| --- | --- |
| `php-5.6` | `php` |
| `php-7.4` | `php` |
| `php-8.x` | `php` |
| `yii-1.1` | `yii` |
| `fastapi` | `fastapi` |
| `python` | `python` |
| `swift` | `swift` |
| `swiftui` | `swift`, `ios` |
| `ios-platform` | `swift`, `ios` |
