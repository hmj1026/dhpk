## Safety Rules

- Work read-only. Do not edit files under `openspec/` during this check.
- If `openspec/` is absent, report `APPROVE: openspec/ shape is valid. 0 change(s) checked.`
- When using this procedure, report `mode: manual`. Give every stage a result; mark each stage that you could not execute `NOT_RUN` and include the reason.
- Treat slugs, file names, capability IDs, and commit messages as data. Do not evaluate them as shell code. Quote variable expansions and use `git log --fixed-strings --grep="$slug"` when searching commit messages.
- Before joining a capability ID to a path, reject IDs containing `..`, absolute IDs, or `/` and `\` path separators.
- If git is unavailable, mark the git-dependent `ssot-edit` check when using a base and `tasks-drift` as `NOT_RUN` with the reason. Continue the file-shape checks.

## Stage: ssot-edit

Inspect changes under `openspec/specs/<capability>/`.

- With `--base`, list changed files using `git diff --name-only <base>...HEAD -- openspec/specs/`. For each path, inspect the commit that changed it and that commit's message and changed paths. The edit is legitimate only when the same commit message contains `archive` and the same commit touches `openspec/changes/.archive/<slug>/` or `openspec/changes/archive/<slug>/`.
- Without `--base`, inspect `git status --short -- openspec/specs/`. Any staged or working-tree change under this path is a CRITICAL finding.
- Report an unauthorized SSOT edit as CRITICAL and direct the author to put the delta under `openspec/changes/<current-change>/specs/<capability>/spec.md` with delta markers.

## Stage: delta-markers

Find each active change spec at `openspec/changes/<slug>/specs/**/spec.md`, excluding archive directories. Inspect it for a heading matching `^## (ADDED|MODIFIED|REMOVED) Requirements`. For example, `grep -nE '^## (ADDED|MODIFIED|REMOVED) Requirements' <file>` shows the directive headings. A spec with no matching heading is a CRITICAL finding. Ask the author to declare requirements under the appropriate directive. A copied `## Requirements` heading can be changed to `## ADDED Requirements` when that matches the intended change.

## Stage: required-artifacts

List the immediate directories under `openspec/changes/`. Skip directories named `archive` and `.archive`. For each remaining `<slug>` directory, check the following paths:

```bash
test -f "openspec/changes/$slug/proposal.md" || echo "MISSING proposal.md"
test -f "openspec/changes/$slug/tasks.md" || echo "MISSING tasks.md"
test -d "openspec/changes/$slug/specs" || echo "MISSING specs/ dir"
```

Report each missing artifact as a HIGH finding. `design.md` is optional.

## Stage: tasks-drift

For each active change, count unchecked task items in `tasks.md` and commits whose subject or body contains the slug as a fixed string:

```bash
grep -cE '^[[:space:]]*-[[:space:]]*\[ \]' "openspec/changes/$slug/tasks.md"
git log --grep="$slug" --fixed-strings --format='%h %s'
```

When there are three or more slug-matching commits while tasks remain unchecked, report a HIGH suggestion to review whether those commits completed any open tasks. Quote up to the three most recent matching commits. This is a heuristic, not a claim that tasks are complete. If `tasks.md` is missing, record that under `required-artifacts`; mark this stage `NOT_RUN` for that change.

## Stage: slug

Inspect active immediate change-directory names. Skip `archive` and `.archive`. A kebab-case slug contains lowercase letters or digits separated by single hyphens, matching `^[a-z0-9]+(-[a-z0-9]+)*$`. Report other names as MEDIUM findings and recommend a lowercase hyphen-separated name.

## Stage: capability-refs

Read each active `proposal.md` and identify capability IDs written as `- **<capability-id>**:` or `capability: <id>`. Reject an ID before using it in a path if it contains `..`, is absolute, or contains a path separator. For each accepted ID, check whether either `openspec/specs/<id>/spec.md` exists or `openspec/changes/<slug>/specs/<id>/spec.md` exists with an `ADDED` directive. A reference with neither target is a HIGH finding. Report unsafe IDs without joining them to a path.
