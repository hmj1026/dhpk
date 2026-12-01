# Frontend-reviewer — JS-module audit patterns

Loaded by the `frontend-reviewer` agent when the dhpk `js` module is
active. Each section describes a pattern to grep for + the verdict shape.

## SSOT-facade adherence

If the project has a canonical AJAX facade (e.g. `MyApp.api.request`,
`MyApp.list.ajaxPromise`, `MyApp.postData`), enforce its use outside
the explicit exemption set.

```bash
# Bare AJAX in non-exempt files (adjust to your project's facade name)
rg -nE '\$\.(ajax|post|get)\(|jQuery\.(ajax|post|get)\(|(^|[^.])\bfetch\(|\baxios(\.|\()' \
    <frontend-root>/ \
    --type js --type ts \
    -g '!<exempt-tier-1.5>/**' -g '!<exempt-tier-1.7>/**' -g '!*.min.js'
```

Findings → CRITICAL if in `Tier 1` files; WARN if in `Tier 1.7` files
(those are the documented deferred-migration set, but each should still
be tracking down).

## Globals attached to `window`

Project convention is usually "globals on `<project-namespace>.*`, never
bare `window`". Grep for `window.<lowercase identifier>` assignments in
non-exempt code:

```bash
rg -n 'window\.[a-z_][a-zA-Z0-9_]*\s*=' \
    <frontend-root>/ \
    --type js --type ts \
    -g '!<exempt-tier-1.5>/**' -g '!*.min.js'
```

Constants on `window.<UPPER_SNAKE>` may be intentional — verdict
INFO unless clearly wrong.

## ESLint tier consistency

When a new file lands under `<frontend-root>/<subdir>/`, it inherits
Tier 1 strict rules. Verify:

1. The file does not appear in `eslint.config.js` Global ignores
   (would silently exempt it from Tier 1).
2. The file is NOT in `module.yaml`'s `js.vendor_globs` (the hook-side
   detector would mis-classify it as `vendor`).
3. If it introduces a new global, the legacy-globals whitelist gets
   updated in all three files (`eslint.config.js`, ambient `.d.ts`,
   `jsdoc-globals.js`) per the three-list sync rule.

## `// @ts-check` line anchoring

Reject substring-match grep usage (`grep -l '@ts-check'`) in any newly
added script. The valid form is the line-anchored regex
`^\s*//\s*@ts-check\s*$`. See the
`js-static-checks` per-leaf rollout task for the rationale and the trap pattern.

## Vendored / minified files

Never edit `*.min.js` directly — edit the source and re-minify. If the
diff includes a `*.min.js` change without a paired source change, flag
HIGH.

## Inline `<script>` blocks in server-side templates

If the project has a template language that emits inline JS (PHP `.php`
views, Rails `.erb`, Django `.html`, etc.), inline `<script>` blocks
typically bypass ESLint unless the project has explicit per-template lint
rules. Flag any large inline block (> ~20 lines) as a candidate to
extract into a `<frontend-root>/<view-name>.js` companion file.

## Removal annotations

Removed code should carry a `// Removed YYYY-MM-DD — <reason>` line when
the reason is non-obvious from git blame (cross-leaf side effect, deferred
re-introduction, etc.). Missing annotation on a non-trivial removal in
a Tier 1.5 file: WARN.

## Template script identifier scope

Server-side templates often hold several `<script>` blocks, each with its
own `$(document).ready(function () { ... })`. A function declared inside one
ready callback is not visible from another; calling it throws a
`ReferenceError` only when the handler fires, so unit tests miss it.

1. List the ready blocks per template.
2. For each changed handler, list its free identifiers (called functions,
   read variables not declared in the handler).
3. For each, find the declaration site and confirm it is in an enclosing
   scope of the handler, or a real global. Exclude browser/ES built-ins,
   `$`/`jQuery`, the project's legacy-globals three-list, and top-level
   declarations in scripts loaded earlier on the same page. Only a
   declaration nested inside another function/callback body (e.g. a
   different ready callback) that is not reachable from the handler counts.

```bash
# Ready blocks and top-level function declarations per template
rg -n 'document\)\.ready|\$\(function|^\s*function\s+\w+' <template-file>
# Declaration sites for one suspect identifier
rg -n '(function\s+NAME\b|(const|let|var)\s+NAME\b|NAME\s*=\s*function)' <frontend-root>/ <view-root>/
```

Finding → HIGH when the declaration is inside a different callback or block.
Fix: hoist the function to a shared scope or attach it to the project
namespace.

## State-class specificity

A state class (`.is-invalid`, `.has-error`, `*-active`) is applied but has no
visible effect when an existing rule for the same element wins.

1. Find every rule that can match the same element and sets the same
   property.
2. Compare on the same property only. `!important` and inline styles
   override specificity.
3. Compute specificity (a,b,c): a = ids, b = classes, attributes,
   pseudo-classes, c = type selectors, pseudo-elements. `:not(X)` counts as
   its argument `X`, not as zero; `:where()` counts as zero.
4. Higher specificity wins; on a tie, later source order wins. `!important`
   and inline styles override both.
5. Flag any CSS comment that claims "higher specificity" and disagrees with
   the computed values.

```bash
rg -n '<element-selector>|<property-name>' <css-root>/ <template-root>/
```

Example: `input[type="text"]:not(.a):not(.b)` is (0,3,1);
`input[type="text"].is-invalid` is (0,2,1) and loses. Finding → HIGH.
Browser-only: confirm with `toHaveCSS` on the toggled element.

## Dynamic insert into rows

Inserting a hint or error node with `insertAfter`, `after`, or `append` into
a table row, flex row, or grid row can make the row taller and break
alignment between the label and the input in that row.

```bash
rg -n 'insertAfter\(|\.after\(|\.append\(|insertBefore\(' <frontend-root>/ <view-root>/
```

Hits are only candidates; each needs this check. Flag only when the row
aligns its items (`align-items`, fixed height, or table cells) and the
inserted node becomes a sibling/child inside that row. Insertion into a
dedicated message slot outside the row is not a finding. Finding → MEDIUM.
Browser-only: compare `boundingBox()` of label and input before and after
the hint shows.

## Re-position after height change

A centered or positioned container (dialog, popover, overlay) computes its
position from its height. Showing, hiding, or removing a child changes that
height, so every such path needs the same re-position call as the initial
show path.

```bash
rg -n 'reposition|recenter|center\(|\.position\(|\.dialog\(' <frontend-root>/ <view-root>/
rg -n '\.(hide|show|remove|empty|slideUp|slideDown)\(' <file>
```

1. List the re-position calls.
2. List the show/hide/remove calls on children of the container.
3. Flag paths with no matching re-position call, unless CSS centers the
   container with no computed offset.

Finding → MEDIUM.
