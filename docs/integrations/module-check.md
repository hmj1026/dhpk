# Portable module checks

`dhpk check <module> --staged` runs one module's existing pre-commit checks against the staged change list. `dhpk check <module> --from-ref <ref> --to-ref <ref>` lists the changes between two Git refs for CI. Both commands run from a Git worktree and need Bash and Git; they do not read a Claude payload or start Node. The module's own tools still need to be installed for its checks to run.

The command returns `0` when checks pass, `1` when a module check fails, and `2` when it cannot complete the request, such as when Git cannot list the changes or the module id is unknown. `paths` is reserved and is not a module id.

Module options accept plain environment names and their legacy `CLAUDE_PLUGIN_OPTION_` names. The legacy spelling takes precedence if both are set. For example, `PHP_CS_FIXER_BIN` and `CLAUDE_PLUGIN_OPTION_PHP_CS_FIXER_BIN` select the PHP CS Fixer executable.

## pre-commit and prek

Pin the dhpk hook repository to a reviewed release tag or commit SHA in the consumer's `.pre-commit-config.yaml`:

```yaml
repos:
  - repo: https://github.com/hmj1026/dhpk
    rev: <dhpk-tag-or-commit-sha>
    hooks:
      - id: dhpk-check-js
      - id: dhpk-check-php-7.4
      - id: dhpk-check-python
      - id: dhpk-check-xcode-tooling
```

The manifest entries invoke `bin/dhpk` with `check <module> --staged` and disable manager-supplied filenames so Git remains the source of the change list. pre-commit and prek install these as scripts; each project's own manager remains responsible for installing the local hook.

## Lefthook

Pin the config remote in the consumer's `lefthook.yml`:

```yaml
remotes:
  - git_url: https://github.com/hmj1026/dhpk
    ref: <dhpk-tag-or-commit-sha>
    configs:
      - docs/integrations/lefthook.yml
```

Make a checkout of that same dhpk revision available locally and set `DHPK_ROOT` to its directory. The remote config then calls its `bin/dhpk` entry point:

```yaml
pre-commit:
  parallel: true
  commands:
    dhpk-check-js:
      run: '"$DHPK_ROOT/bin/dhpk" check js --staged'
    dhpk-check-php-7.4:
      run: '"$DHPK_ROOT/bin/dhpk" check php-7.4 --staged'
    dhpk-check-python:
      run: '"$DHPK_ROOT/bin/dhpk" check python --staged'
    dhpk-check-xcode-tooling:
      run: '"$DHPK_ROOT/bin/dhpk" check xcode-tooling --staged'
```

## GitHub Actions and Gitea Actions

The shared workflow syntax below uses the `github` event context. Gitea Actions exposes the corresponding `github.*` context aliases for the same pull request base and head SHAs. Fetch full history before invoking the checks so those refs are available locally.

```yaml
name: Module checks
on:
  pull_request:

jobs:
  module-checks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: Run dhpk module checks
        shell: bash
        env:
          DHPK_REF: <dhpk-tag-or-commit-sha>
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: |
          set -euo pipefail
          DHPK_ROOT="$(mktemp -d)"
          trap 'rm -rf "$DHPK_ROOT"' EXIT
          git init --quiet "$DHPK_ROOT"
          git -C "$DHPK_ROOT" remote add origin https://github.com/hmj1026/dhpk
          git -C "$DHPK_ROOT" fetch --quiet --depth 1 origin "$DHPK_REF"
          git -C "$DHPK_ROOT" checkout --quiet --detach FETCH_HEAD
          for module in js php-7.4 python xcode-tooling; do
            "$DHPK_ROOT/bin/dhpk" check "$module" --from-ref "$BASE_SHA" --to-ref "$HEAD_SHA"
          done
```

## GitLab CI

This example covers detached and merged-result merge request pipelines. GitLab uses different base refs in those modes; unsupported pipeline types fail closed.

```yaml
module-checks:
  stage: test
  variables:
    GIT_DEPTH: "0"
    DHPK_REF: <dhpk-tag-or-commit-sha>
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - |
      set -euo pipefail
      case "$CI_MERGE_REQUEST_EVENT_TYPE" in
        detached)
          BASE_SHA="$CI_MERGE_REQUEST_DIFF_BASE_SHA"
          HEAD_SHA="$CI_COMMIT_SHA"
          ;;
        merged_result)
          BASE_SHA="$CI_MERGE_REQUEST_TARGET_BRANCH_SHA"
          HEAD_SHA="$CI_COMMIT_SHA"
          ;;
        *)
          echo "Unsupported merge request pipeline type: $CI_MERGE_REQUEST_EVENT_TYPE" >&2
          exit 2
          ;;
      esac
      DHPK_ROOT="$(mktemp -d)"
      trap 'rm -rf "$DHPK_ROOT"' EXIT
      git init --quiet "$DHPK_ROOT"
      git -C "$DHPK_ROOT" remote add origin https://github.com/hmj1026/dhpk
      git -C "$DHPK_ROOT" fetch --quiet --depth 1 origin "$DHPK_REF"
      git -C "$DHPK_ROOT" checkout --quiet --detach FETCH_HEAD
      for module in js php-7.4 python xcode-tooling; do
        "$DHPK_ROOT/bin/dhpk" check "$module" --from-ref "$BASE_SHA" --to-ref "$HEAD_SHA"
      done
```

These local hooks can be bypassed. Enforce required CI results with repository rulesets or branch protection; CI and those rules are the authority.
