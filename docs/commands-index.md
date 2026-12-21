---
description: 'Navigation index for dhpk plugin commands. Internal documentation; not an invocable command.'
---

# Commands Index (dhpk plugin)

> Navigation for slash entries shipped by the dhpk plugin. The plugin ships no
> `commands/` directory; every entry is a skill invoked as `/dhpk:<skill-name>`. External OpenSpec workflows, when that separate
> plugin is installed, use its `openspec-*` skills. dhpk ships no slash commands; these
> are skill entries invoked by skill name.

## 工作入口與交付

| Command | 用途 |
|---------|------|
| `/dhpk:flow-guide` / `/dhpk:flow-drive` | 唯讀 usage discovery、路由與已確認工作的 explicit-only 實作 front door；`flow-drive` 依 task kind 將工作派給對應 role（見 `skills/flow-drive/SKILL.md` 的 Dispatch by task kind）。 |
| `/dhpk:lesson-learn` | 對 agent session log 做有證據的回顧並提出環境改善建議；僅限明確呼叫。 |
| `/dhpk:proposal-analyze` | 深入分析提案並產出 roadmap。 |
| `/dhpk:opsx-apply-resume` | 長時間 `openspec-apply-change` 的 context handoff。 |

## Review、測試與驗證

| Command | 用途 |
|---------|------|
| `/dhpk:tdd-workflow test-generation` | 使用保留的 TDD skill 產生測試；review 使用 `change-verdict` 的 `tests` mode。 |
| `/dhpk:change-verdict --mode tests --coverage` | 使用保留的唯讀 review skill 檢查 coverage。 |
| `/dhpk:diff-review` | 針對 commit、branch 或 merge-base 以來的變更，依 Standards 與 Spec 兩個 Review Axis 做唯讀審查；`change-verdict code` 包裝此 skill。 |
| `/dhpk:precommit` / `/dhpk:repo-verify` | 提交前或完整驗證。 |
| `$change-verdict deps` | 依賴安全風險唯讀稽核；明確要求 `deps fix` 才進行限定修正。 |
| `$change-verdict pending` | 針對指定路徑或目前 diff 派遣 code-reviewer 進行唯讀審查。 |

## Git、發布與工作區

| Command | 用途 |
|---------|------|
| `/dhpk:git-smart-commit` / `/dhpk:create-pr` | 分組提交與建立 PR。 |
| `/dhpk:release-creator` | 版本、changelog、PR、tag 與 CI 的 release 流程。 |
| `/dhpk:git-worktree` | 管理平行 worktree。 |
| `/dhpk:merge-prep` / `/dhpk:pr-summary` | 合併前分析與 open PR 摘要。 |

## Harness、文件與設定

| Command | 用途 |
|---------|------|
| `/dhpk:doc-maintain update` / `/dhpk:doc-maintain codemap` / `/dhpk:doc-maintain refactor` | 更新、產生或精簡文件；`doc-maintain update` 以實作證據與 writing-for-agents 契約為準。 |
| `/dhpk:project-brief` | 將技術內容整理為 PM/CTO 摘要。 |
| `/dhpk:harness-setup` | 設定 plugin；用 `--install hooks\|rules\|scripts\|all` 安裝資產。 |

## 專用工具

| Command | 用途 |
|---------|------|
| `/dhpk:library-author cell-onboard` | 為多 major library CI matrix 新增 cell。 |
| `/dhpk:ui-ux-verify` | 比對 OpenSpec spec 與實際 UI 渲染。 |
| `/dhpk:code-simplify` | 收尾式重構簡化。 |

## 呼叫約定

The former review aliases are retired without forwarding aliases. Use the
read-only `change-verdict` skill with its `code`, `pr`, `security`, `tests`,
`docs`, or `risk` mode. Test generation uses the retained
`tdd-workflow test-generation` capability. The default Claude
discovery artifact is the `common` collection from `manifests/install-profiles.json`;
public profiles are retired. Use `flow-guide help <skill>` for
output and stop-condition metadata. Coverage review uses
`change-verdict --mode tests --coverage`.

For Codex usage discovery, run `$flow-guide help` or `$flow-guide help <skill>`;
use `$flow-guide <help|route|rules|next|close>` for guidance and
`$flow-drive <bounded-task|task-file|confirmed-spec-or-change-id>` for an
explicit native task, and `$flow-drive --help` for read-only usage. Proposal
authoring belongs to external `$openspec-propose`;
OnePassword authentication is the operator action `op signin`.

`git-smart-commit` keeps its existing public name and stable ID. `agy-commit` is
retired without an alias. Dedicated harness governance and its predecessor
commands are retired; their former modes are no longer callable.

- `/dhpk:<name>` — 本 plugin 實際註冊的 Claude plugin namespace；`<name>` 是 canonical public skill 名稱。
- 所有 canonical public skill 名稱都不加前綴（例如 `flow-guide`、`change-verdict`、`git-smart-commit`）；舊的 `dhpk-*` 名稱已退役，不是 command alias。

## 修改本檔時

- 新增或移除 command → 與 `skills/` 目錄及 `docs/commands-index.md` 同步，避免在索引宣稱未註冊的 skill。
- 命令行為變更 → 檢查是否影響 `flow-guide` action、`flow-drive` confirmed
  implementation handoff，或相關 skill handoff。
