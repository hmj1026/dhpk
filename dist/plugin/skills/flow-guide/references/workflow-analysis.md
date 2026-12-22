# Workflow Analysis

本檔改為索引頁，避免把 profile、gate、workflow 細節在每次命中時一口氣載入。

## Read This Only When

- 你正在維護舊連結，或需要快速理解 reference 分拆後的版圖
- 你還沒確定該讀哪一份子 reference

## Reference Map

- `profile-and-project-overrides.md`
  - profile 欄位與通用原則
- `work-item-and-gates.md`
  - OpenSpec / Generic Docs 與 gate matrix
- `script-operations.md`
  - 具體腳本與命令模板
- `projects-index.md`
  - project pack 載入規則
- `projects-generic.md`
  - 通用 project example
- `workflow-feature-delivery.md`
  - Feature Delivery 長版步驟
- `workflow-bugfix.md`
  - Bugfix 長版步驟與 blocker 規則
- `workflow-lightweight.md`
  - Lightweight skip list 與最小驗證
- `handoff-and-verification.md`
  - completion expectations 與 next-action
- `codex-mode.md`
  - retired `--codex` diagnostics and explicit worker/reasoner/second-opinion options
- `dispatch-and-gates.md`
  - planning、implementation、reviewer 建議與 workflow diagram

專案特化的 pack 不放在本 skill 內，而是由使用端專案提供 `@rules/dev-workflow-project.md`（見 `projects-index.md`）。

## Wayfinder Decision Map

Use this only when the destination or owning workflow is unclear and the work
spans more than one session or agent. Record one bounded question, destination
candidates, the settled evidence frontier, and the next decision that unblocks
one route. Preserve the decision record when handing off to `openspec-new-change`; a map,
proposal, design, or task list is planning evidence, not an applied,
verified, pull-request, or archived change.
