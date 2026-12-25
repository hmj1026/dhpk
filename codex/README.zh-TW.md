# dhpk Codex 投影

> **語言**：[English](./README.md) · **繁體中文**

Claude Code **不會**載入此 `codex/` 目錄。這裡把 plugin 的 Claude-side skill 與
agent 轉成 Codex CLI 格式，讓同時使用 Claude Code 與 Codex CLI 的專案不必維護
第二份設定 repo。

native Public Plugin 途徑與其他 distribution surface 請見
[平台安裝 SSOT](../docs/platform-installation.zh-TW.md)。

`codex/skills/` 每個項目都是指向 `../../skills/<public-name>/` flat canonical
package 的 repo-relative symlink；這個 projection 沒有實體 skill copy。Codex
Public Plugin 由 checkout 外的 `dist/plugin/` 建置。

## 安裝

native 途徑是唯一的安裝途徑：

```bash
codex plugin marketplace add hmj1026/dhpk
codex plugin add dhpk@dhpk
```

接著開啟新的 Codex session 並執行 skill `$dhpk-setup`。同步到 `.codex/` 的 project
sync 已移除（ADR-0045）。

## 呼叫 skill

Skill invocation 是 chat syntax，不是 plugin-management command。每個 skill
都在 `agents/openai.yaml` 宣告 public trigger。四個通用 capability family 使用未加
前綴名稱（`flow-guide`、`flow-drive`、
`change-verdict`、`code-trace`）；其他 first-party skill 維持 `dhpk-` 前綴。失敗診斷是獨立的
`$failure-diagnose <symptom>` skill，不是 `code-trace` 的 mode。不要
使用 `$dhpk:<name>` 或 predecessor name；`codex plugin list` 只證明管理層安裝狀態，
仍須確認選定的 family 或 `$dhpk-<name>` 能解析。

主要流程的 Codex 入口是 `$flow-drive <task>`（該 family 被發現時），只分類可用
`$flow-guide route <task>`。Codex 沒有 `/dhpk:do` command。若 `$flow-drive`
未被發現，把 task 交給目前的 session，或在已安裝時使用明確的 `openspec-*` skill；不要虛構
可呼叫的 `/dhpk:do`。

## Agent roles

`codex/agents/` 提供 20 個可直接派送的角色：4 個手動維護的通用角色（`explorer`、
`worker`、`monitor`、`bug-investigator`），以及 16 個由 canonical agent 產生的角色
（`architect`、`code-reviewer`、`security-reviewer`、`database-reviewer`、`tdd-guide`、
`deep-reasoner`、`doc-reviewer`、`planner`、`frontend-reviewer`、
`migration-reviewer`、`e2e-runner`、`qa-executor`、`ui-verifier`、`docs-writer`、
`scoped-worker`、`quick-worker`）。完整 role map、fallback 與 capability gate 見
[`guidance.md`](./guidance.md) 及 [`agent-role-map.json`](./agent-role-map.json)。

每個 `codex/agents/*.toml` 都必須宣告非空的 `name`、`description`、`model_reasoning_effort`
與 `developer_instructions`，以符合 Codex 文件化的 project-local discovery 契約。所有
agent 檔都不設定 `model`：每個 dhpk agent 都會使用你在 Codex 設定的預設模型（`config.toml`
頂層 `model` 或 `[agents]` 預設值），`validate_codex` gate 會拒絕任何 `model` key。Agent 定義
僅使用 TOML；plugin 的 `validate_codex` gate 會強制驗證這份靜態 metadata 契約。

Codex 只有在你信任專案時才載入專案的 `.codex/` 層（見
[Codex 設定文件](https://developers.openai.com/codex/config-advanced)），因此不要預期未受信任的
專案會有 project role。該頁面沒有點名 role 檔案。

靜態 validation 與 current receipt 不等於可派發。必須啟動 fresh Codex session
並實際派發一個非內建 custom role；內建 `explorer` 不能作為 custom registry
canary。只有觀測到真實 spawn 與 targeted wait 才能記為 PASS；此前 named-role
runtime 維持 `NOT_RUN`、`UNAVAILABLE` 或實際觀測到的失敗。精確 ID 仍出現
`unknown agent_type` 時，應分類為 registry failure，不能據此改名或把
GPT-6 family model 換掉；診斷邊界見 [`guidance.md`](guidance.md#role-discovery)。

這 16 個產生的 role 由 `scripts/gen-codex-agents.js` 產生，執行方式如下：

```bash
node scripts/gen-codex-agents.js
```

此 generator 具決定性——來源未變更時重跑不會產生 diff，且不會動到 4 個手動維護 role。

Generator 也會套用 Codex handoff boundary：產生的指示只能參照存在於 `codex/agents/` 的
role。完整的 canonical agent 覆蓋矩陣維護於 `agent-role-map.json`；合併、skill/manual
fallback、capability-gated 或刻意不可用的 role 都必須在該檔案明確列出，不能默默略過。
狀態定義與派發指引見 `guidance.md`。

## 移除

移除 native plugin：先在 session 中執行 `$dhpk-setup uninstall`，再依
[native Codex 步驟](../docs/platform-installation.zh-TW.md#native-codex)操作。殘留的
project sync 見[最後可解除安裝的版本](../docs/platform-installation.zh-TW.md#last-release-with-uninstall)。
若 `.codex/` 內有 project-owned asset，不要移除整個目錄。
