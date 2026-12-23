# dhpk — Claude Code 開發 Harness 插件套件

> **語言**: [English](./README.md) · **繁體中文**
>
> Skill platform 升級指南：[English](./docs/skill-platform-migration.md) · [繁體中文](./docs/skill-platform-migration.zh-TW.md)
>
> 平台安裝 SSOT：[English](./docs/platform-installation.md) · [繁體中文](./docs/platform-installation.zh-TW.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE) [![Version](https://img.shields.io/github/v/tag/hmj1026/dhpk?label=version&sort=semver)](https://github.com/hmj1026/dhpk/tags) [![CI](https://img.shields.io/github/actions/workflow/status/hmj1026/dhpk/ci.yml?branch=main&label=CI)](https://github.com/hmj1026/dhpk/actions/workflows/ci.yml) [![Claude Code Plugin](https://img.shields.io/badge/Claude%20Code-plugin-8A63D2)](https://docs.claude.com/en/docs/claude-code/plugins) [![Codex project sync](https://img.shields.io/badge/Codex%20project%20sync-supported-412991)](./docs/platform-installation.zh-TW.md#codex-project-local-syncsupported) [![Cursor project sync](https://img.shields.io/badge/Cursor%20project%20sync-supported-F2A900)](./docs/platform-installation.zh-TW.md#cursor-project-local-syncsupported)
[![Codex、Cursor、AGY 支援的原生途徑](https://img.shields.io/badge/native%20routes-Codex%20%7C%20Cursor%20%7C%20AGY-brightgreen)](./docs/platform-installation.zh-TW.md#native-codex)

通用、安裝即用的 Claude Code harness。內含**角色導向 agent 名冊**（root-level agent 加 1 個模組範圍 reviewer；見 [`agents/INDEX.md`](./agents/INDEX.md)）、以 `/dhpk:<skill-name>` 呼叫的 skill、task-shaped portable capability family、跨 session 學習 DB（預設關閉）、建議性的 reviewer 派工（code / db / sec / frontend / doc / polyfill / migration）、statusline、harness 腳本，以及 **31 個可選技術棧模組**，涵蓋 PHP、Yii、PHPUnit、Laravel、JavaScript、Vue、Laravel Mix、Next.js、React、Python 與 iOS/Swift。模組可透過 **wrapper-dispatch** 模型在 runtime 提供 hook（詳見 [`docs/hook-extension.zh-TW.md`](./docs/hook-extension.zh-TW.md)）。內附策展過的 Codex CLI projection，適用於雙助理（Claude + Codex）專案。

> **Harness engineering 重於 prompt engineering。** dhpk 把 agent 的運作環境——hooks、reviewer 派工、路由規則、技術棧感知模組——當作施力點。你安裝的不是逐次微調的 one-off prompt，而是一套可重用的 harness，讓正確的檢查自動觸發，並讓模型跨 session 維持在軌道上。

OpenSpec 是**可選的外部整合**——若需要 OpenSpec 工作流指令，請另行安裝 [OpenSpec 插件](https://github.com/Fission-AI/OpenSpec)。dhpk 僅保留自家加值的 `opsx-apply-resume`（長時間 OpenSpec 工作階段的 context handoff）；v0.2.1 起，10 個通用 OpenSpec wrapper skill/command 已從套件中移除，由 OpenSpec 上游提供。

如果你不知道該先叫哪個技能或指令，請先看：**[技能與 Slash Command 快速速查](./docs/skill-command-cheat-sheet.zh-TW.md)**。

## 前置需求

| 工具 | 狀態 | 用途 |
|------|------|------|
| `bash` | 必要 | 所有 hook 與輔助腳本 |
| `node` | dhpk CLI 必要 | `bin/dhpk`、validator 與 installer；Node 24 以上（CI 基線為 Node 26） |
| `git` | 必要 | Artifact 路徑解析；`git rev-parse --show-toplevel` |
| `python3` | Claude Bash gate 必要 | 檢查 credential 讀取，並為選用模組啟用與路由解析 `module.yaml` |
| `jq` | 選用（有 python3 後援） | 較快的 JSON payload 擷取 |
| `docker` | 選用 | 僅由 consumer 明確註冊的 Docker workflow 使用（見 `docs/docker-setup.md`） |
| Codex CLI 執行檔 | 選用 | 只有使用 CLI-backed role/review、`codex exec` 第二意見，或執行 `install-codex-skills.sh` 且希望 Codex 載入同步內容時才需要 |
| Cursor | 選用 | 僅在執行 `install-cursor-harness.sh` 且希望 Cursor 載入專案本地 `.cursor/` harness 時才需要 |
| `cx` CLI | 選用 | 語意化程式碼導覽。`rules/tool-routing.md` 將 `cx overview` / `cx definition` / `cx references` 列為首選工具；reviewer agent 與 `code-trace` family 會引用。未安裝時 → 降級為 `Grep` / `Read`。 |
| `gitnexus` MCP server | 選用 | 透過 MCP 或 `.gitnexus/run.cjs` 直接做 impact、query、context、detect-changes；不再內附六份 wrapper skills。缺少或無法解析的 graph evidence 維持 unresolved，依專案規則用來源證據補足。 |
| `claude-mem` | 選用 | 跨 session 記憶搜尋（`mem-search`）。`rules/tool-routing.md` 用於查找過往決策。未安裝時 → 直接略過。 |

缺少選用工具會以優雅退化處理（腳本 no-op 或跳過該功能）。`python3` 不可用時，Claude Bash gate 會以 exit 2 阻擋。其範圍與限制見 [credential read protection](./docs/hook-extension.zh-TW.md#credential-read-保護)。

外部 code-navigation 工具（`cx`、`gitnexus`、`claude-mem`）**不由 dhpk 內附**，是否安裝由各 consuming 專案決定。dhpk 內附的 rules 與 agents 寫法已預設它們可能不在，會依 [`rules/tool-routing.md`](./rules/tool-routing.md) 自動降級。

## 安裝

請先依 Host 與安裝狀態選路徑。Claude 新使用者會取得目前選定的預設集合；
既有安裝則先預覽 migration，再動 receipt-owned 檔案。`manifests/install-profiles.json`
中的 common collection 是唯一主要安裝預設。

| Host | 推薦路徑 | 第一個驗證 | 證據邊界 |
|---|---|---|---|
| Claude Code | `/plugin marketplace add hmj1026/dhpk`，再 `/plugin install dhpk@dhpk`；需要技術棧模組時另執行 `/plugin install dhpk-stacks@dhpk` | 重開 session 後執行 `/dhpk:flow-guide help` | 預設選擇以 install-profile SSOT 為準；詳細路徑與 receipt 行為見[平台安裝指南](./docs/platform-installation.zh-TW.md) |
| Codex CLI | `codex plugin marketplace add <checkout>`、`codex plugin add dhpk@dhpk`，再執行 `$dhpk-setup`（[指令](#codexcursoragy-的-native-途徑)） | `$flow-guide help` | Codex 支援的原生途徑；紀錄於 `manifests/native-route-evidence.json` |
| Cursor | `cp -R dist/plugin ~/.cursor/plugins/local/dhpk`（[指令](#codexcursoragy-的-native-途徑)） | reload Cursor 並檢查 dhpk skills 與 agents | Cursor 支援的原生途徑；紀錄於 `manifests/native-route-evidence.json` |
| AGY | `agy plugin install dist/plugin`（[指令](#codexcursoragy-的-native-途徑)） | 在新 session 詢問 dhpk agents | AGY 支援的原生途徑；紀錄於 `manifests/native-route-evidence.json` |

### Codex、Cursor、AGY 的 native 途徑

在 checkout 或 release 原始碼封存檔的根目錄執行。

```bash
# Codex：安裝，接著在 session 執行 $dhpk-setup
codex plugin marketplace add <checkout>
codex plugin add dhpk@dhpk
# Codex：更新，接著再執行一次 $dhpk-setup
codex plugin remove dhpk@dhpk && codex plugin add dhpk@dhpk
# Codex：先執行 $dhpk-setup uninstall 再移除
codex plugin remove dhpk@dhpk && codex plugin marketplace remove dhpk

# Cursor：安裝（目標目錄必須不存在）、更新、移除
mkdir -p ~/.cursor/plugins/local && cp -R dist/plugin ~/.cursor/plugins/local/dhpk
rm -rf ~/.cursor/plugins/local/dhpk && cp -R dist/plugin ~/.cursor/plugins/local/dhpk
rm -rf ~/.cursor/plugins/local/dhpk

# AGY：安裝、更新、移除
agy plugin install dist/plugin
agy plugin uninstall dhpk && agy plugin install dist/plugin
agy plugin uninstall dhpk
```

project sync scripts（`install-codex-skills.sh`、`install-cursor-harness.sh`）與
receipt-owned 的 AGY 套件是
[ADR-0045](./docs/adr/0045-one-portable-core-with-per-host-extensions.md) 將退役的舊途徑。
不要與 native 途徑併用。


從 checkout 安裝時，`bash scripts/install.sh --dry-run` 預覽，`bash scripts/install.sh`
安裝。腳本或 CI 情境下，安裝腳本也支援非互動旗標（需要 `claude` CLI）：

```bash
bash scripts/install.sh --dry-run --non-interactive
bash scripts/install.sh --non-interactive --yes
```

`--non-interactive` 會略過所有提示（不選 preset、stack、docker、review agent），
且未加 `--yes` 時不會安裝；`--hook-profile minimal|standard|strict` 指定 hook
profile（預設 `standard`）。需要 `claude` CLI。

本版 generic `dhpk-install` lifecycle CLI 的寫入 action 仍是唯讀邊界；
`install`、`update`、`uninstall` 回傳
`BLOCKED/NOT_IMPLEMENTED`。請使用上表已 characterization 的 adapter。完整指令、
collision、選裝與 rollback 見[平台安裝 SSOT](./docs/platform-installation.zh-TW.md)。僅透過 marketplace 安裝時
`dhpk-install` 不在 `PATH` 上，見
[Marketplace 安裝後的 `dhpk-install` 與 `PATH`](./docs/platform-installation.zh-TW.md#dhpk-install-on-path)。

dhpk 遵循 [Claude Code plugin 標準發布模式](https://docs.claude.com/en/docs/claude-code/plugins)。最快的路徑（不用 clone）：

```bash
claude plugin marketplace add hmj1026/dhpk
claude plugin install dhpk@dhpk --config hook_profile=standard
claude plugin install dhpk-stacks@dhpk --config modules=php-8.x,laravel-11
```

這些 plugin 只含 skill 與 agent，沒有 `commands/` 目錄；以 `/dhpk:<skill-name>` 呼叫
skill，每個已移除的 command 對應哪個 skill 見 BREAKING changelog 條目。技術棧 skill
與模組位於 `dhpk-stacks`。

**遷移指向 `generated/claude-marketplace/package` 的 marketplace：** 已提交的目錄現在是
`dist/`。執行 `/plugin marketplace update dhpk`，再 `/reload-plugins` 或以
`/plugin install dhpk@dhpk` 重新安裝。

Cursor、AGY 與 `dhpk-agent` package 不再提交。請從 GitHub Release 下載
`dhpk-agent`、`dhpk-cursor`、`dhpk-agy` 壓縮檔，或執行
`bin/dhpk distribution build <agent-plugin|cursor-plugin|agy-plugin>` 建置。

Claude 的詳細安裝路徑、更新、migration 與 receipt 管理請見[平台安裝指南](./docs/platform-installation.zh-TW.md)。

**需求**：Claude Code 2.x。目前 dhpk workflow 預設不需要 Codex。選用的
Codex CLI 與外部 app-server 整合見[Codex integration surfaces](#codex-整合面)
及 [`docs/configuration.zh-TW.md`](./docs/configuration.zh-TW.md#codex-mcp-依賴並非-userconfig-旋鈕)。

安裝後隨時可用 `/dhpk:harness-setup` 重新設定（或 `/dhpk:harness-setup --show` 印出目前生效設定）。完整安裝路徑（GitHub vs. 本地 clone）、更新／移除、疑難排解請見 **[`docs/basic-operations.zh-TW.md`](./docs/basic-operations.zh-TW.md)**。完整 `--config` 旋鈕參考見 **[`docs/configuration.zh-TW.md`](./docs/configuration.zh-TW.md)**。

## 你會得到什麼

| 元件 | 數量 | 說明 |
|------|----:|------|
| Agents | Role-based agents | Trigger table 驅動的 reviewer，以及架構、測試、安全、文件、平台與 runtime 等情境型角色。 |
| Slash entries | 以 `/dhpk:<skill-name>` 呼叫的 skill；沒有 `commands/` 目錄 | `/dhpk:precommit`、`/dhpk:harness-setup`、`/dhpk:change-verdict pending`、`/dhpk:git-smart-commit`、`/dhpk:opsx-apply-resume`、`/dhpk:ui-ux-verify`、`/dhpk:diff-review`（對 commit 範圍做 Standards 與 Spec 審查；`change-verdict --mode code` 會包裝它）、`/dhpk:lesson-learn`（僅限明確呼叫、針對 agent session log 的回顧）等 |
| Canonical skills | Inventory 管理的 package | 每個 capability 只有一個具名 package，來源固定在 `skills/<public-name>/`；非 family package 維持 `skills/dhpk-*/` contract；portable family 負責整併介面。 |
| 技術棧模組 | 可選技術棧模組 | PHP、Yii、PHPUnit、Laravel、JavaScript、Vue、Laravel Mix、Next.js、React、Python、`library-author` 與 iOS/Swift 模組 |
| Hooks | 5 個事件 | PreToolUse（編輯安全與合併 Bash safety/Git branch-safety gate）、PostToolUse/PostToolUseFailure（validation diagnostics）、SessionStart（核心 dispatch 指引）、SubagentStop（fast-worker liveness cleanup 與未提交 writer advisory） |
| Hook dispatchers | 1 | `pre-bash-dispatch.sh` 合併 deterministic shell 與 Git branch-safety gate |
| Harness 腳本 | Repository 管理的 scripts | precommit-runner、verify-runner、codemap generator、dep-audit |
| Codex 發布 | Inventory 管理的 project 與 native surface | 專案同步使用 receipt 管理的 projection；[distribution surfaces 指南](./docs/distribution-surfaces.zh-TW.md)與[平台安裝 SSOT](./docs/platform-installation.zh-TW.md)說明 native package 與 Host helper。 |

呼叫語法會依 surface 不同：

| Surface | 語法 | 範例 |
|---|---|---|
| Claude plugin skill | `/dhpk:<public-skill-name>` | `/dhpk:flow-guide` |
| Codex skill | discovery 後使用 `$<public-skill-name>` | `$flow-guide help` |

Portable capability family 使用未加前綴的 public name；其他 first-party skill 維持避免
全域撞名的 `dhpk-` 前綴。完整遷移對照見
[`docs/skill-platform-migration.zh-TW.md`](./docs/skill-platform-migration.zh-TW.md)。
Lifecycle、public name 與 publication surface 以
`manifests/distribution-inventory.json` 為準，不以本段 prose 為 SSOT。

Codex 使用者不必猜參數：執行 `$flow-guide help` 查看可用的 Codex 名稱，或執行
`$flow-guide help <skill>` 取得單一 metadata-only usage card。產生的 catalogue 在
[`skills/flow-guide/references/codex-usage-catalog.json`](./skills/flow-guide/references/codex-usage-catalog.json)，
人類閱讀版在 [`docs/codex-skill-usage.zh-TW.md`](./docs/codex-skill-usage.zh-TW.md)。

## 常見工作流

安裝完成後，日常開發建議遵循以下五步標準工作流（Claude Code 使用 `/dhpk:<name>`，Codex 使用 `$<name>`）：

1. **諮詢與路由**：不確定指令或流程時，直接提問：
   ```text
   /dhpk:flow-guide route 釐清登入流程          # 命中 code-trace；只給建議
   /dhpk:flow-guide route --go 釐清登入流程    # 單一有界 handoff；code-trace 是 implicit-eligible
   /dhpk:failure-diagnose 登入 redirect loop                   # 追查 Bug 根因證據
   ```
2. **規格確認後實作**：需求與邊界確認後，呼叫實作入口（由 `tdd-workflow` 引導測試先寫；需要選擇 seam、活體測試環境或獨立 RED owner 時派 `tdd-guide`，再由 `fast-worker` 進行 production GREEN）：
   ```text
   /dhpk:flow-drive "修正收據總額，並依收據明細驗證。"
   /dhpk:flow-drive --help
   ```
3. **變更審查**：程式碼修改完成後，派遣各專業領域 Reviewer：
   ```text
   /dhpk:change-verdict pending                       # 由 code-reviewer 對待審變更做唯讀審查
   /dhpk:change-verdict --mode code                  # 唯讀 code verdict（包裝 diff-review：Standards 與 Spec 兩軸）
   /dhpk:diff-review <fixed-point> [spec locator]    # 對 commit 範圍做獨立的 Standards 與 Spec 審查
   ```
4. **提交前驗證**：品質把關，確保 Lint、型別與測試全數通過：
   ```text
   /dhpk:precommit                                   # 執行本機快速/完整驗證管線
   /dhpk:repo-verify                                      # 執行跨專案完整驗證
   ```
5. **提交與 PR**：確認全綠後安全交付：
   ```text
   /dhpk:git-smart-commit                                # 智慧分組組織 Git commit
   /dhpk:create-pr                                   # 建立目標為 develop 的 PR
   ```

`flow-guide` 是唯讀的 help、route、rules、next、close owner。`route` 不帶 `--go` 只
提供建議；`route --go` 最多 handoff 一個可用的 implicit-eligible target，絕不執行
explicit-only target。`實作密碼重設郵件通知` 不在高精確率 route table 裡（`NO_MATCH`）。
沒有命中的查詢維持 deliberate classification。`--go` 不會為 miss 建立 handoff。
`flow-drive` 是 explicit native task/help entry，只接受一個有界 task、task-file
路徑或已確認的 specification/change ID，並使用目前 Host 與 Model。拆成多張工單的
規格視為一個成果，依相依順序完成各工單。在 task 內，
它會依工作類型（搜尋、根因推理、seam／RED 測試設計、實作、審查、驗證）派給 Host 提供的對應 role。它沒有
使用者可見的 worker、reasoner、provider、planner 或 architecture selector。提案 authoring 由外部
`$openspec-propose` skill 負責。另見
[OpenSpec authoring handoff](./docs/agent-guidance/openspec-authoring.md) 與
[feasibility comparison guidance](./docs/agent-guidance/feasibility-comparison.md)。
這五步是通用節奏，不是必跑管線。檔案數量不會啟動它。該步證據若已存在且
仍適用就跳過。具體任務形狀（修 bug、新增功能、舊系統變更、準備 PR）見
[任務情境](./docs/basic-operations.zh-TW.md#task-scenarios)
（[English](./docs/basic-operations.md#task-scenarios)）。

完整的 inspect → route → implement → review → verify → handoff 流程請看
**[基本操作指南](./docs/basic-operations.zh-TW.md)**。

---

## userConfig

`dhpk` 有 21 個旋鈕、`dhpk-stacks` 有 22 個，全部可在安裝時用 `--config <key>=<value>` 設定，也可隨時用 `/dhpk:harness-setup` 重新設定。完整參考（每個旋鈕在哪裡設定、所有選項、專案層級覆寫語法）見 **[`docs/configuration.zh-TW.md`](./docs/configuration.zh-TW.md)**。

```bash
claude plugin install dhpk-stacks@dhpk \
  --config modules=php-7.4,php-8.x,laravel-6,laravel-11,phpunit-9,library-author
claude plugin install dhpk@dhpk --config hook_profile=standard
```

精選的模組組合請見 `manifests/install-profiles.json`。

common collection 是唯一主要安裝預設。舊 `minimal`、`full` 與 `compat-v1`
選擇只保留作為歷史 receipt metadata，不是目前的發布選項。Host 支援與安裝
細節請見[平台安裝指南](./docs/platform-installation.zh-TW.md)，發布責任請見
[distribution surfaces 指南](./docs/distribution-surfaces.zh-TW.md)。source tree 仍是 authoring tree。

## Codex 整合面

dhpk 的核心——hooks、建議性 reviewers、Smart Router 與 workflow
skill——不需要 Codex MCP server。選用的 Codex 整合是彼此分離、責任清楚的
surface：

| Surface | 名稱／入口 | 需要 | 失敗或邊界 |
|---------|----------|------|----------|
| CLI-only Codex path | `change-verdict --mode code --backend cli`；同族 role：`codex-worker`、`codex-reasoner`、`codex-reviewer` | Codex CLI 執行檔與 hardened wrapper 的 Bash shell-out；不需要 MCP server | 缺少 `codex` 時回報 optional backend 不可用；預設仍使用 current-model path |
| 外部 app-server plugin | `openai/codex-plugin-cc` 與其 `/codex:*` 指令 | 明確安裝外部 plugin；它驅動 `codex app-server` | 與 dhpk skill、CLI review 及已退休的 MCP 機制彼此獨立 |
| 歷史上的已退休 MCP | `mcp__codex__codex`、`mcp__codex__codex-reply` 與 `codex mcp-server` | 本次 migration 已退休；目前沒有 dhpk capability 需要或建議它 | 僅供歷史說明。見[retirement ledger](./docs/skill-platform-migration.zh-TW.md#alias-free-codex-mcp-retirement-ledger)與[capability-parity matrix](./docs/codex-mcp-capability-parity.md)了解各 capability 的 successor |

上表的 MCP 列是歷史資料，不是設定路徑。它記錄過去退休的 Codex-backed
route 使用過的 transport，以及 capability 現在移到哪個 backend-neutral owner。
目前沒有任何 dhpk skill 或 command 依賴該 server；parity matrix 記錄每項能力保留的
CLI、current-model 或 isolated-review 行為。

`CODEX=on` 與 `/dhpk:do --codex` 是已移除的 legacy MCP-peer interface，不是
`codex exec`、Flow Drive option 或外部 app-server plugin 的 alias。請使用明確的
`/dhpk:flow-drive` 以目前 Host 執行 task。共用 Codex CLI role 僅能透過其支援的
delegated-dispatch caller 使用。若支援的 migrated skill 需要第二意見，則明確指定
`codex exec`。legacy flag 只會產生 deprecation diagnostic，
不會選到 hidden backend。

過去 `/dhpk:codex-security` 的語義現在由 backend-neutral `change-verdict` security
mode 負責；過去的 review family 若需要 CLI review，請使用
`change-verdict --mode code --backend cli`。兩者都不會抵達已退休的 MCP server。
Migration guide 同時記錄歷史九項 MCP ledger 與本次 0.54 的 21 筆 retirement wave。

OnePassword 驗證是 operator action，不是可 discovery 的 skill：需要 credentials 時，
由 operator 在 terminal 執行 `op signin`；interactive auth、session token 與 vault
資料不得放入 prompt、receipt 或產生出的 projection。

## 外部 code-navigation 工具

`cx`、`gitnexus`、`claude-mem` 是**可選**依賴——不由 dhpk 內附、不自動安裝。內附的 agents / skills / rules 寫法已預設它們可能不存在，並透過 [`rules/tool-routing.md`](./rules/tool-routing.md) 提供確定性的降級路徑。

| 工具 | 主要使用者（節錄） | 缺失時影響 |
|------|------------------|-----------|
| `cx` CLI | Agents：`code-reviewer`、`doc-reviewer`、`doc-updater`、`frontend-reviewer`、`migration-reviewer`、`refactor-cleaner`。Skills：`code-trace`、`library-author`（`polyfill-audit` mode）。Rule：`tool-routing.md`（`cx overview` / `cx definition` / `cx references` 為首選）。 | 失去 sub-200 token 的檔案概覽與 AST 等級的符號讀取——降級為 `Grep` + `Read`（耗 token 較多，精度較低）。 |
| `gitnexus` MCP | Agents 與 execution/tool-routing rules 直接使用外部 graph tools；不另發 wrapper skill。 | 缺少跨檔案 impact、safe rename 與 graph change evidence；依適用專案規則補足來源證據，不能把 UNKNOWN 視為安全或用 find-and-replace rename。 |
| `claude-mem` | Rule：`tool-routing.md` 的「Past decisions (cross-session)」入口。 | 失去跨 session 記憶搜尋；當前 session 仍可從 scrollback 取得脈絡。 |

詳細的路由判斷規則見 [`rules/tool-routing.md`](./rules/tool-routing.md)；prose 與 sub-agent 樣板版本由 `code-trace` family 的 `select-tool` mode 提供。

## Rules（資源層）

`rules/` 內附六份 plain-markdown 資源，**不註冊於 `plugin.json`**，由 consuming 專案自行 opt-in。在專案 `CLAUDE.md` 內以 `@${CLAUDE_PLUGIN_ROOT}/rules/<file>.md` 載入。目前提供：

- `execution-policy.md` — pre-plan checklist、anti-loop、self-check gate。
- `tool-routing.md` — 上述 `cx` / `gitnexus` / `claude-mem` 決策樹。
- `anti-rationalization.md` — 防止檢查失敗時的事後合理化。
- `model-economics.md` — 成本/分級 SSOT：role→model-tier 對照表、reviewer 升級規則，以及 deep-reasoner/fast-worker 的 effort 調節。
- `execution-policy-kernel.md` — execution policy 的精簡核心。
- `dhpk-project-conventions.md` — 開發 dhpk 本身的慣例；consumer 專案自行提供各自的慣例。

## 模組

**模組**是有標籤、有版本號的 skill + 參考資料 + hook + trigger 貢獻組合，由 `userConfig.modules` 控管啟用。同一軸線（PHP / Laravel / PHPUnit）的模組是**加法式**的——橫跨 Laravel 6–11 的函式庫應全數啟用以取得累積指引。目前內附：

**PHP 語言基線** — 依你 composer `require.php` 約束涵蓋的版本選擇：
- **`php-5.6`** — 禁止 7.0+ 語法；提供 polyfill 指引。
- **`php-7.4`** — typed properties、arrow functions、null coalescing assignment，以及 php-cs-fixer、pre-commit lint、phpstan、psalm 指引。任何 formatter hook 均由 consumer 明確註冊。
- **`php-8.x`** — readonly、enums、match、named args、attributes、first-class callable syntax。

**框架**：
- **`yii-1.1`** — Yii 1.1：alias autoload、`CActiveRecord` / `CDbCriteria`、`accessRules`、XSS / CSRF 預設。需要 `php-5.6`。
- **`laravel-5.4`** — Laravel 5.4（LTS，2017/02）：Blade components & slots、route model binding、middleware groups、realtime facades、markdown mailables、Elixir → Mix 轉換；5.3 → 5.4 陷阱。需要 `php-5.6`。
- **`laravel-6`** … **`laravel-11`** — 每個主版本一個模組。各版本：Eloquent / collection / cast / migration / queue / event / mail / notification / package-discovery 差異；Testbench 對照；deprecated 牆。

**測試**：
- **`phpunit-5.7`** — PHPUnit 5.7 assertion API 與用法。需要 `php-5.6`。
- **`phpunit-9`** / **`phpunit-10`** / **`phpunit-11`** — 各主版本 API 差異（`createMock` vs `createPartialMock`、attribute-based metadata、deprecation surface）。

**前端**：
- **`js`** — JS / TS 工具鏈。ESLint flat-config 分層策略（Tier 1 嚴格 / 1.5 core-exempt / 1.7 deferred-migration / globals）、per-leaf `// @ts-check` 漸進啟用、按需 ESLint 反饋，以及 pre-commit `npm run <lint> + <typecheck>` gate。框架無關。
- **`vue-2`** — Vue 2（Options API 時代，`^2.5`）：`data()` / `computed` / `methods` / `watch` + 生命週期結構、props-down + `$emit` events-up、Vue 2 reactivity 陷阱（`Vue.set` / 陣列索引與長度）、`@vue/test-utils` 1.x + `vue-jest` 3 SFC 測試。早於 Composition API。
- **`laravel-mix`** — Laravel Mix 5（`^5.0.9`，webpack 4）：`webpack.mix.js` 入口/輸出對映、`mix()` versioning + manifest、`dev` / `watch` / `hot` / `prod` 腳本階梯、新版 Node 上 prod build 的 legacy-OpenSSL flag。
- **`nextjs-15.5`** — Next.js 15.5（穩定的 15.x 線；15.6 未曾發布穩定版，v15.5.19 之後仍有 patch）。App Router、`next typegen`、穩定 typed routes（`typedRoutes`）、beta Turbopack 生產建置（`next build --turbopack`）、React 18/19 雙支援，以及 `next lint` 棄用（16 移除）。
- **`nextjs-16`** — Next.js 16（現行穩定主版本，16.2.x）。Turbopack 於 dev + build 預設啟用、Request API 改為 async-only（`params`/`searchParams`/`cookies`/`headers`）、Node.js 20.9+ / TypeScript 5.1+ 下限、`next lint` 與 AMP 移除、`next/image` `priority`→`preload`、`next upgrade` CLI（16.1）。支援 React 18.2+/19（建議 React 19，但非必需）。
- **`react-18`** — React 18（2022 年 3 月）。`createRoot`/`hydrateRoot`（`react-dom/client`）、automatic batching、可選用的 concurrent features（`startTransition`/`useTransition`/`useDeferredValue`）、streaming SSR（`renderToPipeableStream`）、新 hooks（`useId`/`useSyncExternalStore`/`useInsertionEffect`），以及 StrictMode 於 dev 重複執行 effect。React 18.2+ 是 Next.js 16 支援的下限。
- **`react-19`** — React 19（2024 年 12 月）。Actions 與 async transitions、新 hooks（`useActionState`/`useOptimistic`/`useFormStatus`、`use()`）、`ref` 作為一般 prop（免 `forwardRef`）、`<Context>` 直接當 provider、document metadata 自動 hoist、資源預載（`preload`/`preinit`）、穩定的 Server Components。移除 `ReactDOM.render`/`hydrate`、function component 的 `propTypes`/`defaultProps`、legacy Context 與 string refs。Next.js 16 建議但非必需。

**Python**：
- **`python`** — Python 3.10+ 基線：type hints、dataclasses / pydantic、async-await 紀律、logging，以及 post-edit ruff 回饋 hook 與 pre-commit ruff + 型別檢查（pyright 或 mypy）gate。專案根目錄由最近的 `pyproject.toml` 自動偵測。
- **`fastapi`** — 非同步 web-API 指引：router 與 dependency injection、Pydantic schema、SQLAlchemy 2.0 async session、Alembic migration 安全。新增 db / sec 路徑觸發。需要 `python`。
- **`pytest`** — pytest + pytest-asyncio 策略、in-memory fixture、`httpx.AsyncClient` API 測試、coverage 下限。需要 `python`。

**跨版本**：
- **`library-author`** — 多主版本 PHP 函式庫（Laravel 6–11、Monolog 2/3、PHPUnit 8–11、Flysystem 1/3 等）的跨版本膠水。附帶**第六色** `polyfill-reviewer` agent（由 reviewer trigger table 建議）、`library-author` skill（`polyfill-audit` 與 `cell-onboard` mode；`/dhpk:library-author cell-onboard`）、OpenSpec artifact guard，以及雙測試套件映射輔助。在包含 runtime 版本 guard（`version_compare`、`class_exists`、`method_exists`、`Composer\InstalledVersions::*`）的 `.php` 編輯時自動選取。

**iOS / Swift**（依賴鏈式——每個都 `requires: swift`；可用 `ios-app` 安裝 profile 一次啟用整套）：
- **`swift`** — Swift 6 strict-concurrency 基線 + Swift 5.10 / iOS 17 相容性 + Swift 6.2 approachable-concurrency。整套套件的基礎。
- **`swiftui`** — MVVM + Coordinator、Observation（`@Observable` / `@Bindable`）、`NavigationStack` 路由、Combine / UIKit 互通。需要 `swift`。
- **`ios-platform`** — health/PHI iOS SDK：Core Data 加密、CryptoKit + Keychain、actor 離線儲存、Vision OCR、LocalAuthentication、UserNotifications、HealthKit、隱私合規。需要 `swift`。
- **`swift-testing`** — XCTest + Swift Testing、XCUITest、snapshot 測試、3 層測試分類、protocol-DI host testing。需要 `swift`。
- **`xcode-tooling`** — SwiftLint 指引、xcodebuild/SPM pre-commit build+test gate（generic build destination、模擬器自動回退、工具鏈不存在時自動跳過），以及 `ios-icon-gen` skill。需要 `swift`；任何 SwiftLint hook 由 consumer 明確註冊。

啟用後，模組會：
- 將其 skill 以 `dhpk:<skill-name>` 形式暴露（例如 `dhpk:laravel`、`dhpk:phpunit`、`dhpk:vue-2-notes`）。*（無論 `modules` 為何，所有內附模組的 skill **描述**都會列出——見下方預算說明。）*
- 為 reviewer 派工貢獻框架特定路徑的觸發規則。
- 可在 `modules/<m>/hooks/` 提供選用 hook 腳本；由 consumer 明確註冊。詳見 [`docs/hook-extension.zh-TW.md`](./docs/hook-extension.zh-TW.md)。
- 由 `dhpk-stacks` 的 SessionStart 回報為已啟用模組。

> **Skill 列表永遠載入，不受模組控管。** Claude Code 在載入時就會從 plugin manifest 註冊每個內附模組的 skill *描述*，因此 `modules` 控管的是 **hook、路徑觸發與 SessionStart 啟用行，而不是** skill 列表（[#12](https://github.com/hmj1026/dhpk/issues/12)；這是 plugin manifest 的限制，`skillOverrides` 也無法隱藏 plugin skill）。在啟用多個技術棧的機器上，這可能超出 Claude Code 的 skill 列表預算，使描述被截斷或遺漏（可用 `/doctor` 查看）。請在 `settings.json` 調高 `skillListingBudgetFraction`（預設約為 context window 的 1%，可試 `0.02`–`0.03`）以保留完整描述；或安裝較少模組，或在不需要的專案以 `/plugin` 停用整個 plugin。

### 新增模組

```bash
mkdir -p modules/<stack>-<version>/{skills,references}
cat > modules/<stack>-<version>/module.yaml <<'EOF'
name: <stack>-<version>
display_name: "..."
version: 0.1.0
description: "..."
requires: []
triggers:
  code: { extensions: [], paths: [] }
  db:   { extensions: [], paths: [] }
  sec:  { extensions: [], paths: [] }
provides:
  skills: []
EOF
```

至少新增一個 `modules/<stack>-<version>/skills/<name>/SKILL.md`。接著在 `.claude-plugin/plugin.json` 註冊路徑：

```json
"skills": [..., "./modules/<stack>-<version>/skills/"]
```

在 manifest 中 bump 插件 `version`。執行以下 source checks：

```bash
node scripts/ci/validate-plugin.js
node scripts/ci/validate-skills.js --strict
```

這些檢查涵蓋 repository source。Marketplace 使用產生出來的實體 package
`dist/claude-marketplace/package`，其中不含僅供開發使用的 root `CLAUDE.md`。若要取得
Claude CLI official evidence，請直接驗證已安裝的 cache：

```bash
claude plugin validate <installed>/.claude-plugin/plugin.json --strict
```

release consumer gate 會記錄 staged 檢查；當 `claude plugin list --json` 回報
`installPath` 時，也會驗證該 installed cache。結果非零即阻擋完成。若 CLI 沒有提供
`installPath`，gate 會記錄 installed-cache 證明為 `NOT RUN`、回傳 `FAIL` 並阻擋完成；
不得宣稱 official PASS。請在本 README 中說明新模組。

模組可在 `modules/<stack>-<version>/hooks/` 內提供 hook 腳本；啟用方式依 hook 類型而異：

- `post-edit-*.sh` — 明確註冊後才執行 advisory post-edit 工作。
- `pre-bash-*.sh` / `pre-commit-*.sh` — module active 時會透過合併的
  `PreToolUse(Bash)` dispatcher 自動執行；非零 status 可能阻擋 Bash 呼叫。

Dispatcher 契約與 `js` 模組的完整範例詳見 [`docs/hook-extension.zh-TW.md`](./docs/hook-extension.zh-TW.md)。

### 模組參考資料中的外部路徑佔位符

模組 `references/*.md` 可能包含專案特定的路徑佔位符：

- `<framework-source>` — 框架原始碼本機 checkout（例如 Yii framework）。
- `<project-root>` — 你的專案根目錄。
- `<container-workdir>` — docker container 內的 `-w` 工作目錄。
- `<docker-bind-mount>` — bind-mount 進 container 的主機路徑。

當你在專案筆記中引用模組內容時，請替換掉這些佔位符。

## 接上 statusline

插件規格本身沒有 statusline 元件，請在專案的 `.claude/settings.json` 中手動加入：

```json
{
  "statusLine": {
    "type": "command",
    "command": "bash ${CLAUDE_PLUGIN_ROOT}/scripts/statusline/statusline.sh"
  }
}
```

Statusline 會渲染 `[branch] +staged ~modified | docker:status | profile=<p> | mod=<active>`，並退回到全域 `~/.claude/statusline.sh` 取得 token/模型/rate-limit 行。

## 同步 Codex CLI 內容

此 project sync 是 ADR-0045 將退役的舊途徑；新安裝請使用 [native 途徑](#codexcursoragy-的-native-途徑)。

適用於同時使用 Claude Code 與獨立 Codex CLI 的專案（與上方已退休的 MCP 機制不同，
這條路徑不需要 MCP server），支援路徑是 `bash
/path/to/dhpk/scripts/hooks/install-codex-skills.sh`。sync 需使用 repository
checkout；已安裝的 Claude plugin 不含 `codex/`。預設 hybrid
projection 讓 skill/supporting asset 連回 plugin root，但 agent TOML 一律 materialize
為實體檔；`--copy` 則是整體實體化的可攜 fallback。它會把明確策展的 Codex projection
放進專案 `.codex/`。[issue #88](https://github.com/hmj1026/dhpk/issues/88) 的乾淨安裝
materialization 驗證目前已對正式實體 package 通過。完整政策與說明見
**[`docs/basic-operations.zh-TW.md`](./docs/basic-operations.zh-TW.md#同步-codex-cli-內容)**。

## 同步 Cursor project-local harness

此 project sync 是 ADR-0045 將退役的舊途徑；新安裝請使用 [native 途徑](#codexcursoragy-的-native-途徑)。

若希望 Cursor 從專案本身載入 dhpk skills、subagents、`.mdc` rules 與 commands
（而不只依賴 `~/.cursor/plugins/local/`），支援路徑是
`bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh`。sync 需使用
repository checkout；已安裝的 Claude plugin 不含 `cursor/`。預設
仍採全 symlink 預設；`--copy` 是可攜 fallback。installer 會寫入
schema-v3 receipt `.cursor/.dhpk-installed.json`，且不會寫入
`.cursor/hooks.json`。`dist/on-demand/dhpk-cursor/` 仍留給 marketplace／user-plugin
路徑。完整政策見 **[`docs/platform-installation.zh-TW.md`](./docs/platform-installation.zh-TW.md)**。

## 遷移現有專案

若專案已有自己的 `.claude/` harness，dhpk 支援分階段的並行安裝 → hook 對齊 → 切換流程，每階段都有 rollback gate。完整 6 階段步驟見 **[`docs/basic-operations.zh-TW.md`](./docs/basic-operations.zh-TW.md#遷移現有專案)**。

## 儲存庫結構

```
dhpk/
├── .claude-plugin/
│   ├── marketplace.json          # dhpk 與 dhpk-stacks 條目（source 位於 dist/claude-marketplace/）
│   └── plugin.json               # authoring tree 的 manifest，含 userConfig
├── agents/                       # 角色 agent（root-level agent 加 1 個模組 reviewer；INDEX.md 為導覽用）
├── skills/                       # SSOT：Inventory 管理的扁平 canonical package，根目錄為 skills/<public-name>/（portable family 名稱不加前綴）
├── templates/                    # hook 引導用範本（graduation-candidates.md — 首次 graduation 執行時複製到 .claude/artifacts/）
├── rules/                        # plain-markdown 治理規則（execution-policy、tool-routing、anti-rationalization、model-economics 等）— 不在 plugin.json 內；由 consuming 專案的 CLAUDE.md 以 ${CLAUDE_PLUGIN_ROOT}/rules/*.md opt-in
├── modules/                      # 31 個可選用模組；skills/ 項目為相對 symlink projection
│   ├── php-5.6/, php-7.4/, php-8.x/        # {module.yaml, references/, hooks/（僅 php-5.6 與 php-7.4）}
│   ├── yii-1.1/                            # Yii 1.1 框架
│   ├── phpunit-5.7/, phpunit-9/, phpunit-10/, phpunit-11/
│   ├── laravel-5.4/, laravel-6/ … laravel-11/  # 每個主版本一個（5.4 需要 php-5.6）
│   ├── js/{module.yaml, hooks/, references/}
│   ├── python/{module.yaml, hooks/}、fastapi/、pytest/   # Python 基線 + web-API + 測試策略
│   ├── vue-2/, laravel-mix/                # 前端：Vue 2 SFC + Laravel Mix 5 資產管線
│   ├── nextjs-15.5/, nextjs-16/         # Next.js React 框架
│   ├── react-18/, react-19/             # React 函式庫（各主版本）
│   ├── library-author/{module.yaml, agents/, skills/, references/}
│   └── swift/, swiftui/, ios-platform/, swift-testing/, xcode-tooling/  # iOS/Swift 套件（xcode-tooling 另含 hooks/ 與 skill 腳本）
├── hooks/hooks.json              # PreToolUse / PostToolUse / PostToolUseFailure / SessionStart / SubagentStop 連線設定
├── scripts/
│   ├── hooks/                    # 核心 hook，含 pre-edit-guard.sh、pre-bash-dispatch.sh、session-start.sh、subagent-stop-verify.sh、_lib/{payload,portable-sed,portable-timeout}.sh
│   ├── statusline/statusline.sh
│   ├── codemaps/、lib/、release/、setup/、validate/
│   └── （agy-adapt-agents、dep-audit、install 等）
├── docs/
│   ├── configuration.md、configuration.zh-TW.md      # 完整 userConfig 參考
│   ├── basic-operations.md、basic-operations.zh-TW.md # 安裝與工作流生命週期
│   ├── distribution-surfaces.md、distribution-surfaces.zh-TW.md
│   ├── skill-platform-migration.md、skill-platform-migration.zh-TW.md
│   ├── hook-extension.md、hook-extension.zh-TW.md
│   ├── recommended-permissions.md
│   ├── docker-setup.md、docker-setup.zh-TW.md、subagent-prompt-template.md
├── cursor/                       # Cursor project-local 雙軌（Cursor 不會自動載入）
│   ├── AGENTS.md                 # Cursor 雙路徑指引
│   ├── skills/                   # 指向 canonical skills/ 的相對 symlink
│   ├── agents/、rules/*.mdc
├── codex/                        # Codex CLI 雙軌（Claude Code 不會自動載入）
│   ├── AGENTS.md                 # Codex 專屬指引
│   ├── README.md、README.zh-TW.md # 如何同步進專案
│   ├── skills/                   # 指向 canonical skill 的相對 symlink
│   ├── agents/、config.toml.example
├── dist/claude-marketplace/      # 已提交的 Directory Plugin（package/）與 dhpk-stacks（stacks-package/）
├── distribution/                 # 這兩個 package 的手寫來源
├── .agents/plugins/marketplace.json  # repo-scoped Codex marketplace descriptor
├── manifests/
│   ├── distribution-inventory.json  # lifecycle/name/surface SSOT（schema v2）
│   ├── install-profiles.json         # 精選模組組合
│   └── module-catalog.json           # 模組設定 SSOT
├── docs/                        # 版控的指南、ADR 與契約（見 docs/README.md）
│   ├── design/, evidence/       # 忽略版控的本機開發紀錄
├── openspec/specs/              # 版控的已接受行為規格
├── README.md、README.zh-TW.md、SECURITY.md、CHANGELOG.md、LICENSE、.gitignore
```

## 開發

要迭代插件原始碼本身（不走 install/reinstall 迴圈），用 `--plugin-dir` 直接載入 working tree：

```bash
git clone https://github.com/hmj1026/dhpk ~/projects/dhpk
claude --plugin-dir ~/projects/dhpk
```

對插件檔案的編輯，需要 `/reload-plugins` 後才會生效（hook、MCP、LSP），或重啟 session（monitor、skill 列表）。

Marketplace 安裝路徑（`claude plugin install`）會把插件複製到 `~/.claude/plugins/cache/`，所以對原始 repo 的編輯在那裡不會生效，必須 `claude plugin update dhpk@dhpk` 才會更新。

### 測試與驗證

在新的 checkout 或 worktree 中，先安裝一次 markdown lint workspace：

```bash
npm ci --workspace=tools/markdown-lint --ignore-scripts
```

常用本機檢查指令（完整規範見 [AGENTS.md](./AGENTS.md) 與 [CI test selection](./docs/maintainer/ci-test-selection.md)）：

```bash
node tests/<name>.test.js                                                                # 編輯時跑單一測試
node tests/run-all.js $(node scripts/maintainer/related-tests.js --base origin/develop)  # 啟發式相關測試
npm run validate                                                                         # 政策、schema、markdown 與連結檢查
DHPK_TEST_JOBS=2 npm test                                                                # 本機全套測試
npm run gen:fixpoint && npm run check:generated                                          # 修改 canonical 來源（skills、agents、rules、modules、manifests）後必跑
node scripts/ci/validate-changelog-fragments.js                                          # 檢查 changelog.d/ fragment 或 .none 標記
```

### Benchmarks

- [Reachability benchmark](./benchmarks/reachability/README.md) — 跨 Host 可達性基準測試與 section coverage anchors（`section-coverage.json`，由 `tests/reachability-sections.test.js` 驗證）。
- [Worker context benchmark](./docs/worker-context-benchmark.md) — context budget 與效率量測（`npm run test:research-budgets`）。

## 安全

漏洞請私下回報，不要開公開 issue。支援版本、回報管道與回應時程見[安全政策](./SECURITY.zh-TW.md)。

## 授權

採用 [MIT License](./LICENSE) 釋出。Copyright (c) 2026 Paul.

發布歷史見 [CHANGELOG.md](./CHANGELOG.md)。
