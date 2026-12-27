# 平台安裝指南

> **Languages**: [English](./platform-installation.md) · **繁體中文**

## 範圍與 runtime 證據（#848/#854）

安裝驗收涵蓋選定的格式、資源、設定、所有權與生命週期檢查。只有選定的整合
變更、啟用缺陷或明確 native 要求，才需要 native runtime 證據。必要檢查不可用或
失敗時仍不是通過。Skills-only 安裝不代表所有 Host 都已有 runtime proof。

本文件是 dhpk 各 distribution surface 的安裝、驗證、支援層級與 rollback
SSOT。package 或 manifest 只能證明結構；只有指定的 consumer probe 找到
projection 內容後，才能宣稱 client 可呼叫。

<a id="surface-matrix"></a>

## Surface matrix

> 以下指令使用簡短的 `dhpk-install ...` 形式。僅透過 marketplace 安裝時它不在 `PATH` 上；
> 見 [Marketplace 安裝後的 `dhpk-install` 與 `PATH`](#dhpk-install-on-path)。

| Surface | 安裝 | 更新／移除 | 驗證 | 支援邊界 |
|---|---|---|---|---|
| Claude Code 預設（Repository Marketplace） | `/plugin marketplace add hmj1026/dhpk`，再 `/plugin install dhpk@dhpk`（checkout：`bash scripts/install.sh`） | Session 內：`/plugin marketplace update dhpk`，再 `/reload-plugins`。終端機途徑（需要 `claude` 執行檔）：`claude plugin marketplace update dhpk`，再 `claude plugin update dhpk@dhpk`，然後重新啟動 Claude Code；`/reload-plugins` 適用於 session 內途徑。移除用 `/plugin uninstall dhpk@dhpk` | Fresh-session `/dhpk:flow-guide help`；`dhpk-install claude status --strict` | 結構檢查可通過；consumer discovery 在實際觀察前維持 `NOT_RUN` |
| Claude Code 技術棧模組 | `/plugin install dhpk-stacks@dhpk`（需要 `dhpk`） | Session 內：同上。終端機途徑：執行上述指令後，另執行 `claude plugin update dhpk-stacks@dhpk`。移除時先於 `dhpk`：`/plugin uninstall dhpk-stacks@dhpk`。`modules` 在此 plugin 的設定 | Fresh-session `/dhpk:harness-setup --show` | 只含技術棧 skill 與模組；`modules` 選取前沒有任何模組啟用 |
| Claude Code Directory Plugin（`dhpk-lite`，純指引） | 未上架官方 Claude Plugin Directory（`NOT_PUBLISHED`）；請改裝 Full Plugin：`/plugin marketplace add hmj1026/dhpk`，再執行 `/plugin install dhpk@dhpk`（套件來源：`dist/claude-directory/package`）；與 Full Plugin `dhpk` 互斥 | 安裝 `dhpk@dhpk` 前先透過 `/plugin uninstall dhpk-lite` 停用／移除 `dhpk-lite` | Fresh-session `/dhpk-lite:flow-drive` | 純指引（`/dhpk-lite:<skill>`）；隨附套件內的每個 catalog skill（其中 6 個透過 `mode: manual` 的 Manual Procedure 執行）及其 agents；不含 hooks、scripts、`userConfig`、`agents/INDEX.md` 與外部 CLI agents |
| Codex Public Plugin（native） | 於 checkout：`codex plugin marketplace add <checkout>`、`codex plugin add dhpk@dhpk`，再於 session 執行 `$dhpk-setup` 取得 subagents | [更新與移除](#native-codex) | `node scripts/maintainer/native-route-probe.js --host codex` | 紀錄為 `PASS` 時，為 Codex **支援的原生途徑**；不可與殘留的 project sync 併用 |
| Cursor 本機套件（Portable Core，未驗證） | 僅適用於 Cursor desktop app，於 checkout 或 release 原始碼：`cp -R dist/plugin ~/.cursor/plugins/local/dhpk`（目標目錄必須不存在） | [更新與移除](#native-cursor) | 無：沒有 probe | 本版 Cursor 沒有受支援的 native 途徑；未經 release gate 驗證 |
| AGY `agy plugin install`（Portable Core） | 於 checkout 或 release 原始碼：`agy plugin install dist/plugin` | [更新與移除](#native-agy) | `node scripts/maintainer/native-route-probe.js --host agy` | 紀錄為 `PASS` 時，為 AGY **支援的原生途徑**；不可與已退役的 receipt-owned AGY 安裝併用 |
| Codex project-local sync | 已移除 | 本版沒有指令；見[最後可解除安裝的版本](#last-release-with-uninstall) | `dhpk-install codex-native status --project-root <dir>` | 依 ADR-0045 移除；請用 [native 途徑](#native-codex) |
| OpenAI Public Plugin Directory（Codex 與 ChatGPT Work） | 公開 listing 出現後，在產品 Plugins Directory 搜尋 DHPK | 使用該產品的 plugin manager | 核准的公開 listing，以及每個 Host 的 fresh-session workflow probe | 目前僅為 candidate，狀態 `NOT_PUBLISHED`；local/repository marketplace 僅供開發 |
| Standard Agent Plugin | 已退役：不再進行本機安裝或更新；見[最後附有封存檔的版本](#last-release-with-archives) | [手動移除本機目錄](#cursor-local-package-upgrade) | `dhpk-install agent-plugin status` | 依 ADR-0045 退役；請用 [AGY](#native-agy) 的 native 途徑。Cursor 沒有：見[未驗證的本機套件](#native-cursor) |
| Cursor standard Agent Plugin（`dhpk-agent`） | 已退役：不再進行本機安裝或更新 | [手動移除目錄](#cursor-local-package-upgrade) | `dhpk-install agent-plugin status` | 依 ADR-0045 退役；沒有受支援的 native 途徑：見[未驗證的本機套件](#native-cursor) |
| Cursor Plugin（`dhpk-cursor`） | 已退役：不再進行本機安裝或更新 | [手動移除目錄](#cursor-local-package-upgrade) | `dhpk-install cursor status` | 依 ADR-0045 退役；沒有受支援的 native 途徑：見[未驗證的本機套件](#native-cursor) |
| Cursor project-local sync | 已移除 | 本版沒有指令；見[最後可解除安裝的版本](#last-release-with-uninstall) | `dhpk-install cursor status --project-root <dir>` | 依 ADR-0045 移除；沒有受支援的 native 途徑：見[未驗證的本機套件](#native-cursor) |
| AGY native plugin | 已移除：自訂的 receipt-owned installer | 備份目錄並移走，或見[最後可解除安裝的版本](#last-release-with-uninstall) | `dhpk-install agy-plugin status` | 依 ADR-0045 移除；請用 [native 途徑](#native-agy) |

<a id="cross-host-installation-matrix"></a>

## Cross-Host installation and verification matrix

此矩陣作為所有 Host 入口、明確 installer 資料來源選擇、遷移與復原邊界，以及驗證指令的單一可連結索引（與英文 SSOT 同步）。

| Host／surface | Canonical entrypoint(s) | 資料來源選擇器（ADR-0038） | 遷移與所有權備註 | 驗證指令 |
|---|---|---|---|---|
| Claude Code（`claude`） | `/plugin install dhpk@dhpk`、`/plugin install dhpk-stacks@dhpk`、`bash scripts/install.sh`、`scripts/setup/install-assets.sh`（或 Skill 內 `skills/harness-setup/scripts/install-assets.sh`） | 所屬 plugin/package root（`dhpk_plugin_root` / `package-root.js`）；`install-assets.sh` 使用 `--source <dir>` / `--source-artifact <dir>` | 勿同時啟用 `dhpk@dhpk` 與 `dhpk-lite`；專案 asset 使用獨立 Asset Receipt `.claude/dhpk/.dhpk-asset-receipt.json`（`dhpk.asset-receipt.v1`） | `dhpk-install claude status --project-root <dir> --strict --json`、`node scripts/ci/check-duplicate-discovery.js --host claude --project-root <dir>`、`claude plugin validate /path/to/dhpk --strict` |
| Claude Code Directory（`dhpk-lite`） | 官方 Claude Plugin Directory 為 `NOT_PUBLISHED`；請改裝 Full Plugin（`/plugin marketplace add hmj1026/dhpk`，再執行 `/plugin install dhpk@dhpk`）（套件來源：`dist/claude-directory/package`） | 自包含精簡套件（script-backed skill 使用 `mode: manual`） | 安裝 `dhpk@dhpk` 前先移除 `dhpk-lite` | `npm run validate:directory-plugin`、fresh-session `/dhpk-lite:flow-drive` |
| Codex Public Plugin（`codex-native`） | `codex plugin marketplace add <checkout>` + `codex plugin add dhpk@dhpk` + `$dhpk-setup` | 已提交的 Portable Core `dist/plugin/` | Codex **支援的原生途徑**（[步驟](#native-codex)）；與殘留的 project sync 互斥 | `node scripts/maintainer/native-route-probe.js --host codex`、`dhpk-install codex-native status --strict` |
| Cursor 本機套件 | `cp -R dist/plugin ~/.cursor/plugins/local/dhpk`（僅 desktop app） | 已提交的 Portable Core `dist/plugin/` | Cursor 沒有受支援的 native 途徑；未經 release gate 驗證（[步驟](#native-cursor)） | 無；在 desktop app 中人工檢查 |
| AGY `agy plugin install` | `agy plugin install dist/plugin` | 已提交的 Portable Core `dist/plugin/` | AGY **支援的原生途徑**（[步驟](#native-agy)） | `node scripts/maintainer/native-route-probe.js --host agy` |
| 殘留的 project sync（Codex、Cursor） | 無；由[最後可解除安裝的版本](#last-release-with-uninstall)移除 | 無 | 已移除（ADR-0045）；status 將殘留 receipt 回報為 `RETIRED_ROUTE` | `dhpk-install codex-native status --project-root <dir> --strict`、`dhpk-install cursor status --project-root <dir> --strict` |
| Cursor／Standard Agent Plugin（`agent-plugin`，已退役的本機套件） | `dhpk-install agent-plugin status`，再手動移除 `~/.cursor/plugins/local/dhpk-{agent,cursor}` | 無；[之後的版本不建置封存檔](#last-release-with-archives) | 已退役（ADR-0045）；只保留 status 與移除。Cursor UI marketplace hash cache（`~/.cursor/plugins/cache/dhpk/`）非 SSOT（`CACHE_DRIFT`，notice） | `dhpk-install agent-plugin status --strict` |
| AGY 自訂安裝（`agy-plugin`，installer 已移除） | `dhpk-install agy-plugin status` | canonical target `~/.gemini/config/plugins/dhpk/`；legacy `$HOME/.gemini/antigravity-cli/plugins/dhpk/` | 已移除（ADR-0045）；status 回報該安裝。`FOREIGN_CHECKOUT` 與 `AMBIGUOUS_TARGETS` fail closed | `dhpk-install agy-plugin status --strict` |
| Grok Build（`grok`，只有 status） | `grok plugin marketplace add hmj1026/dhpk` + `grok plugin install dhpk --trust`；`dhpk-install grok status`；[Grok Build](#grok-build) | 無：status 讀取 Grok Build 回報的路徑 | Grok Build **支援的原生途徑**（[步驟](#native-grok)）。`dhpk-install` 不為 Grok Build 安裝、更新或移除任何內容。Grok Build 自行安裝的副本由它管理；其他副本屬於 Claude Code | `dhpk-install grok status --project-root <dir> --strict --json`、`grok inspect` |
| 跨 Host 診斷 | `dhpk-install status --all`、`node scripts/ci/check-duplicate-discovery.js`、`node scripts/release/release-rehearsal.js` | 所屬 checkout／套件根目錄（`scripts/lib/package-root.js`）；Install History 使用 `DHPK_INSTALL_HISTORY_FILE` / `XDG_STATE_HOME` | 不可傳入裸 `codex` 給 `dhpk-install`（exit 64）；請改用 `codex-native` | `dhpk-install status --all --project-root <dir> --strict --json`、`node scripts/ci/check-duplicate-discovery.js --project-root <dir>` |

<a id="dhpk-installer-root-contract"></a>

### 資料來源選擇契約（`DHPK_INSTALLER_ROOT`，ADR-0038）

依 [ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md)，可執行程式碼與 installer payload 資料有嚴格邊界：

- **可執行程式碼根目錄**：Bash 腳本（`dhpk_plugin_root` / `$HERE`）與 Node.js 模組（`scripts/lib/package-root.js` `resolveOwningPackageRoot`）永遠從自身所屬的實體套件解析可執行碼，**絕不**讀取或注入 `CLAUDE_PLUGIN_ROOT` 來選取執行期腳本或 installer 邏輯。
- **已移除的 installer 選擇器（`DHPK_INSTALLER_ROOT`）**：Codex 與 Cursor 的 project sync installer 讀取此變數。兩者已移除；native 途徑不使用它。
- **Checkout validator 變數（`DHPK_ROOT`）**：在 consumer 專案外執行 repository validator 或測試（`scripts/ci/...`、`tests/...`）時，維護者命令慣例會設 `DHPK_ROOT=/absolute/path/to/dhpk`。

只需要 Flow Drive 的 Codex 使用者，可將完整且固定版本的 canonical skill
安裝到目前專案。安裝、明確更新／移除，以及 managed installation 切換方式，請見
[Flow Drive 單技能指南](./flow-drive-standalone.md)。

## Prerequisites 與版本假設

以下各安裝段落使用對應表格列。此 repository 會記錄 package 與 schema
版本；Codex CLI 最低版本 0.159.0 是由 `gpt-6.1-terra` 的模型需求推得，
並未在 0.159.0 上實測（dhpk 於 2026-11-01 在 0.166.0 探測），其他 consumer client 的最低版本尚未驗證。release evidence 必須記錄
實際 client version 與 probe result；不可由 package check 推導 runtime
`PASS`。

| Route | Client／版本假設 | OS 與 shell 假設 | 必要 tooling | Evidence gate |
|---|---|---|---|---|
| Claude Code | 支援 marketplace/plugin；最低版本尚未建立 | Client 支援的 OS 與 POSIX shell | `bash`、`python3`、Claude Code | 執行 installer，並在 fresh session 觀察 selected package |
| Codex Public Plugin（native） | 支援 marketplace/plugin 命令的 Codex CLI；執行 `codex --version`；最低 Codex CLI 0.159.0（role 使用 `gpt-6.1-terra`，需 0.159.0+；2026-11-01 於 0.166.0 探測） | Linux、macOS 或 WSL shell；同一專案沒有殘留的 project sync | `codex`、marketplace access、`git` | 執行 marketplace route 並記錄 CLI 輸出；CLI/route 缺少時為 `UNAVAILABLE` 或 `BLOCKED` |
| OpenAI Public Plugin Directory | Codex 或 ChatGPT Work 的 public plugin manager；最低 client version 尚未建立 | 產品支援的 client 或 web surface | 已發布的 DHPK listing 與 account access | 公開 listing 核准並可見前維持 `NOT_PUBLISHED`；分別記錄 client version 與 fresh-session discovery |
| Standard Agent Plugin | 實作 Agent Plugins 1.0.0 schema 的 consumer；最低 client version 尚未建立 | client 支援的 OS；package validation 從 POSIX shell 執行 | 已驗證的 Agent Plugin loader；Node.js 僅供結構驗證 | 執行兩個 package 命令，再記錄 client discovery evidence |
| Cursor standard Agent Plugin | 接受 portable package 的 Cursor desktop/plugin loader；記錄 Cursor version；最低版本尚未建立 | Cursor 支援的 desktop OS；local path 為 `~/.cursor/plugins/local/` | Cursor Customize → Plugins 或 local loader；Node.js 僅供 validation | reload 後觀察 discovered skills/MCP；無 loader 為 `UNAVAILABLE` 或 `BLOCKED` |
| Cursor Plugin（本機套件，未驗證） | 支援 `.cursor-plugin/plugin.json` 的 Cursor plugin loader；記錄 Cursor version；最低版本尚未建立 | Cursor 支援的 desktop OS；local path 為 `~/.cursor/plugins/local/` | Cursor reload/UI、local filesystem、無 secret 的 variable 設定；以 Agent provenance 比對 shared IDs | reload 後觀察每個 selected native component 與 hook 行為；只有明確 matrix overlay 才能有 Cursor `skills/` |
| AGY native plugin | `agy` version 與 AGY model/tool enum 尚未鎖定；可用時記錄 `agy --version`；已觀察 AGY 1.5.32 從 canonical path `~/.gemini/config/plugins/dhpk/` 載入，AGY 1.4.12 從 legacy path `~/.gemini/antigravity-cli/plugins/dhpk/` 載入 | Linux、macOS 或 WSL POSIX shell；install root 為 user scope | Node.js、`git`、generated package，以及 optional `agy` CLI | 先做 structural validation；`agy plugins list` 只列 import，隔離 HOME 的 `agy agents` 才是 native load；未執行適用且明確請求的 native probe 時，runtime 保持 `NOT_RUN` |

Claude Bash gate 需要 `python3`；缺少時 gate 以 exit 2 阻擋。範圍與受控擷取見
[credential read 保護](./hook-extension.zh-TW.md#credential-read-保護)。

## Status vocabulary

- `PASS`：適用證據已執行並驗證。
- `FAIL`：適用檢查失敗。
- `NOT_RUN`：規劃中的證據尚未執行。
- `NOT_CONFIGURED`：未選取 surface，也沒有 marker。
- `SKIP_INCOMPATIBLE`：指定 capability 沒有支援表示法，且已記錄 fallback。
- `BLOCKED`：明確要求，但 prerequisite 或 route 缺失。
- `UNAVAILABLE`：必要 client/tooling 未安裝或未提供。

不可把 static manifest、marketplace entry、generated file 或 enabled flag
直接轉成 runtime `PASS`。

## DHPK Change Verdict 的 discovery 與呼叫

DHPK review capability 保留公開名稱 `change-verdict` 與能力識別碼
`dhpk.skill.change-verdict`。支援顯示名稱的 Host 可以顯示
**DHPK Change Verdict**；這只是顯示標籤，不是第二個 skill 或 alias。

| Host route | Discovery 與選取 | 公開呼叫 |
|---|---|---|
| Claude Code | 安裝／更新後開啟 fresh session，選取顯示為 `DHPK Change Verdict` 的 DHPK plugin skill | `/dhpk:change-verdict --mode code` |
| Codex Public Plugin | 公開 listing 核准後，在 fresh session 的 plugin 選單選取 `DHPK Change Verdict` 列；目前仍是 `NOT_PUBLISHED` | `$change-verdict --mode=code` |

Discovery 與實際呼叫要分開記錄。套件或選取列只算 discovery
證據；尚未執行的呼叫維持 `NOT_RUN`，Host 缺少能力則記 `UNAVAILABLE`。

## Claude Code 安裝路徑

DHPK 提供兩種 Claude Code 發布版本。請只安裝其中**一種**（切勿同時啟用 `dhpk` 與 `dhpk-lite`，因為兩者的 skill 與 agent 名稱重疊）：

1. **Full Plugin（`dhpk`，Repository Marketplace — 本機開發推薦）：**包含執行期 hooks、guardrails、helper scripts、`userConfig`、技術棧模組（`dhpk-stacks`）與 `/dhpk:<skill>` 入口。
2. **Directory Plugin（`dhpk-lite`，純指引版；目前為 `NOT_PUBLISHED`，無法從官方 Claude Plugin Directory 安裝，找不到上架項目時請改裝 Full Plugin：`/plugin marketplace add hmj1026/dhpk`，再執行 `/plugin install dhpk@dhpk`）：**隨附每個 catalog skill 與不需外部 CLI 的 agents，省略 hooks、scripts、`manifests/`、`userConfig`、`agents/INDEX.md` 與 3 個外部 CLI agent（`codex-worker`、`codex-reasoner`、`agy-worker`）。6 個 script-backed skill（`flow-guide`、`git-smart-commit`、`harness-setup`、`precommit`、`release-creator`、`opsx-apply-resume`）透過各自的 `references/manual-procedure.md`（`mode: manual`）執行，`skill-next-map.json` 置於套件根目錄供 `/dhpk-lite:<skill>` 純指引路由使用。若要從 `dhpk-lite` 升級為 Full Plugin，請先執行 `/plugin uninstall dhpk-lite`，再依下方 marketplace 步驟安裝。

## Claude Code marketplace 安裝（推薦）

在 Claude Code 內從 marketplace 安裝：

```text
/plugin marketplace add hmj1026/dhpk
/plugin install dhpk@dhpk
```

技術棧模組與技術棧 skill（`swift`、`php`、`laravel`、`yii1`、`js-static-checks`、
`python`、`react`、`nextjs`）在第二個 plugin 中，它需要 `dhpk`。專案使用某個技術棧
時才安裝，再於其 `modules` 設定選擇模組：

```text
/plugin install dhpk-stacks@dhpk
```

這些 plugin 只含 skill 與 agent，沒有 `commands/` 目錄：以 `/dhpk:<skill-name>`
呼叫 skill，例如 `/dhpk:repo-verify`、`/dhpk:harness-setup`。每個已移除的
command 名稱對應哪個 skill，見 BREAKING changelog 條目。

若要固定版本，以 tag 加入 marketplace，例如
`claude plugin marketplace add hmj1026/dhpk@vX.Y.Z`。固定的 marketplace 不會更新，
除非移除後重新加入。

從 checkout 根目錄安裝時，先把該 checkout 加入為 marketplace（只需一次），再預覽並執行安裝腳本：

```bash
claude plugin marketplace add "$PWD"
bash scripts/install.sh --dry-run
bash scripts/install.sh
```

安裝腳本、`bin/` 內的啟動器、啟動器啟動的 Node 指令、本指南或 dhpk 報告請你為專案執行的腳本，
以及資產安裝器不使用相對路徑或位於專案內的 `PATH` 項目。各進入點在啟動時移除這些項目一次，之後啟動的程式全部沿用結果。專案包含工作目錄的
專案，以及 `--project-root` 或 `--workspace` 指名目錄（資產安裝器為 `--target`）的專案。目錄的
專案是指其本身或上層中最外層含 `.git` 項目的目錄（位於家目錄或其上層的 `.git` 不計）；沒有這種
目錄時就是該目錄本身。家目錄、其上層與 `/` 在此不算專案，因此家目錄下的項目仍可使用。Host CLI
（`claude`、`codex`、`grok`、`agy`）的查找較嚴格：以 `--project-root` 或 `--workspace` 指名的目錄即使是家目錄或其上層也
算入。只在專案內找到的 `claude` 會讓安裝腳本停止。

指名的目錄會計算兩次：依它實際指向的目錄，以及依包住你所寫路徑的儲存庫（路徑中的連結可能離開
該儲存庫）。`--target` 尚不存在時，以最近的既有目錄計算。

因此 `dhpk run -- <cmd>` 的沙箱不含包住 workspace 的儲存庫內的 `PATH` 項目。

限制：在 dhpk 能過濾 `PATH` 之前就已解析的名稱，以及你要求使用的專案工具，不在範圍內：

- 啟動器與腳本是經由 `PATH` 中的 `bash` 啟動（`#!/usr/bin/env bash`），你自己輸入的 `node` 亦同。
- hook、status line（`statusline.sh`）與 Skill 輔助腳本由 Host 或 agent 啟動，包含
  `version-diff.sh`、`run-skill.sh`、`resolve-feature.sh` 與 `git-hooks/install.sh`；它們使用其
  shell 的 `PATH`。
- `dhpk check <module>` 從載入模組檢查開始就使用你的 `PATH`；`verify-handoff` 在 `--` 之後的命令亦同。
- 你在專案外的 `PATH` 目錄建立、指向專案檔案的連結，只有 Host CLI 與 `node` 的查找會拒絕。該檔案
  的內容會隨專案改變。
- dhpk checkout 的 maintainer 腳本只把該 checkout 視為自己的內容。

腳本或 CI 情境下，安裝腳本也支援非互動旗標（需要 `claude` CLI）：

```bash
bash scripts/install.sh --dry-run --non-interactive
bash scripts/install.sh --non-interactive --yes
```

`--non-interactive` 會略過所有提示，且未加 `--yes` 時不會安裝；
`--hook-profile minimal|standard|strict` 指定 hook profile（預設 `standard`）。

`dhpk@dhpk` 提供 shared catalog 的 `common` 入口與必要的 Host runtime/reference。開啟 fresh Claude session 並執行 `/dhpk:flow-guide help`；實際觀察前，runtime evidence 維持 `NOT_RUN`。安裝流程不建立另一個 common variant。

### 遷移指向 `generated/` 的 marketplace

較早 checkout 加入的本機 marketplace 可能仍指向
`generated/claude-marketplace/package`；提交的目錄現在是 `dist/`。
更新 marketplace，再 reload 或重新安裝：

```text
/plugin marketplace update dhpk
/reload-plugins
```

若 plugin 仍從舊路徑載入，重新安裝：

```text
/plugin uninstall dhpk@dhpk
/plugin install dhpk@dhpk
```

若該 marketplace 是從早於改名的本機 checkout 路徑加入，執行
`/plugin marketplace remove dhpk` 後重新加入。

Maintainer 可為開發檢視產生單一 optional capability：

```bash
node scripts/ci/gen-claude-profile-bundles.js --standalone <stable-id> --out /tmp/dhpk-standalone
```

Generic `dhpk-install` 寫入仍是 `BLOCKED` / `NOT_IMPLEMENTED`；請使用下方
host-specific adapters。Rollback 應恢復 previous receipt 的 package identity，
或使用 version-pinned compatibility package；rollback 不會恢復 alias。

<a id="claude-asset-installer"></a>

### Claude 專案資產安裝程式與獨立 Asset Receipt

若要將選定的 Claude 專案資產（`hooks`、`rules`、`scripts` 或 `all`）複製到
`<project>/.claude/dhpk`，請使用 `scripts/setup/install-assets.sh`（或透過
`/dhpk:harness-setup --source-artifact <dir> --install <group>` 呼叫 Skill 內的
`skills/harness-setup/scripts/install-assets.sh`）：

```bash
bash scripts/setup/install-assets.sh \
  --source /path/to/dhpk \
  --target /path/to/project/.claude/dhpk \
  --install all --plan --json
```

`TARGET/.dhpk-asset-receipt.json`（`schema: dhpk.asset-receipt.v1`）是獨立的
**Asset Receipt**（獨立於跨 Host 的 Projection Journal）。每個目標檔案會分類為：

- `updatable`：目標不存在，或自 Asset Receipt 記錄其 SHA-256 後未曾修改（不需
  `--force` 即自動更新）。
- `unchanged`：與新來源位元組完全相同（略過，且即使其他衝突中止執行也會被納管進
  receipt）。
- `user-modified`：由 receipt 納管但已被使用者本地修改。
- `unmanaged-existing`：不在 Asset Receipt 中且與新來源內容不同。

`--plan --json` 會輸出 `schema: dhpk.asset-plan.v1`（`verdict: READY | CONFLICT | BLOCKED`）
而不寫入檔案。`user-modified` 與 `unmanaged-existing` 衝突會在未提供 `--force` 時以
exit `3` 中止；提供 `--force` 時，覆寫前會先將差異檔案備份至
`TARGET/.dhpk-asset-backups/<UTC timestamp>/`。路徑中任何 symlink 元件一律 fail
closed（exit `4`），即使加 `--force` 亦然；未納管的舊版 runner（`TARGET/scripts/` 下的
`precommit-runner.js`、`verify-runner.js`、`harness-audit.js`）以 exit `3`
（`LEGACY_RUNNER_CONFLICT`）中止且無法以 `--force` 覆寫。缺少 `python3` descriptor
能力時在任何變更前以 exit `2` 停止（純文字 `--dry-run` 可在無 `python3` 時執行）。
預設 `--install rules` / `--install all` 只寫入
`<parent-of-TARGET>/rules/dhpk-overrides.md` 覆寫檔，不複製上游政策（`--vendor`
可恢復不建議使用的逐字複製）。

## Codex、AGY、Grok Build 的 native 安裝途徑

請優先使用這些途徑（[ADR-0045](adr/0045-one-portable-core-with-per-host-extensions.md)）。
Cursor 沒有受支援的 native 途徑；下面的 Cursor 段落描述未經驗證的本機套件。
Codex 與 AGY 途徑安裝 checkout 或 release 原始碼封存檔中已提交的 `dist/plugin/`，指令在該根目錄執行。
[Grok Build 途徑](#grok-build)則把本儲存庫加入為 marketplace。
這些途徑與 Claude Code marketplace 是僅有的受支援安裝途徑。project sync 與自訂的 AGY installer 已移除（ADR-0045）。
其中任一項的殘留安裝可能讓同一名稱列出兩次；見
[最後可解除安裝的版本](#last-release-with-uninstall)。

只有當 `manifests/native-route-evidence.json` 中的紀錄為 `PASS` 時，該途徑才算支援。
`node scripts/maintainer/native-route-probe.js --host <codex|agy|grok> --write`
會在 disposable home 中重做檢查（Codex 與 AGY 使用已登入的 client，Grok Build 不需要登入），
並記錄 client 版本、套件版本、各項 check 與結果。它不在 CI 執行。`UNAVAILABLE` 或 `NOT_RUN` 不會覆蓋先前的 `PASS`。

<a id="native-codex"></a>

### Codex native plugin

這是 Codex 的支援的原生途徑。最低 Codex CLI：0.159.0。

```bash
codex plugin marketplace add hmj1026/dhpk
codex plugin add dhpk@dhpk
```

若使用 checkout，改用 `codex plugin marketplace add <checkout>` 加入本機副本。接著開啟
session 並執行 `$dhpk-setup`。它會先顯示計畫，經你核准後才寫入 dhpk
subagents。之後請開新的 session。

更新，之後再執行一次 `$dhpk-setup`。若使用本機 checkout，請改在其中執行 `git pull` 取代第一個指令，
該指令只接受 Git marketplace：

```bash
codex plugin marketplace upgrade dhpk
codex plugin remove dhpk@dhpk
codex plugin add dhpk@dhpk
```

移除：先在 session 中執行 `$dhpk-setup uninstall`，再執行：

```bash
codex plugin remove dhpk@dhpk
codex plugin marketplace remove dhpk
```

probe 以 checkout 形式執行兩個安裝指令；它直接執行 `dhpk-setup` 的 script，而非 skill。
probe 未執行：更新與移除指令。若 `codex` 或 marketplace 途徑不存在，記錄
`UNAVAILABLE` 或 `BLOCKED`。Codex manifest 不得視為 Agent Plugins conformance 的證明。

<a id="native-cursor"></a>

### Cursor 本機套件（未驗證）

本版 Cursor 沒有受支援的 native 途徑。下列指令未經 release gate 驗證，僅適用於 Cursor desktop app：Cursor CLI 已退役，`PATH` 上的 `cursor-agent` 現在是 Grok Build CLI。目標目錄必須不存在：

```bash
mkdir -p ~/.cursor/plugins/local
cp -R dist/plugin ~/.cursor/plugins/local/dhpk
```

重新載入 Cursor。更新或移除：

```bash
rm -rf ~/.cursor/plugins/local/dhpk
cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # 僅更新時
```

安裝、更新與移除指令已於 2026-12-24 在 checkout 中以臨時 `HOME` 依原文執行。

2026-12-25 人工檢查：Windows 上的 desktop app 3.36.4（現在自稱 Grok Build）從 `.cursor/plugins/local/dhpk-portable-probe` 載入了一份套件的 probe 副本。上述指令建立的 `dhpk` 目錄未在該 app 中檢查。[#2549](https://github.com/hmj1026/dhpk/issues/2549) 記錄的數量為 21 個 skill、30 個 subagent 與 5 個 rule。該次檢查未執行任何 subagent。Windows app 讀取的是 Windows 家目錄的 `.cursor/plugins/local/`，不是 WSL 發行版的家目錄。

<a id="native-agy"></a>

### AGY native install

這是 AGY 的支援的原生途徑。`agy plugin install` 會直接取代既有的
`~/.gemini/config/plugins/dhpk/`，不會詢問。取得 checkout：執行
`git clone https://github.com/hmj1026/dhpk`，並在其根目錄操作。若該處有自訂的 AGY 安裝或你自己的
檔案，請先備份目錄並移走：

```bash
agy plugin install dist/plugin
```

更新。請先取得新版：在 checkout 執行 `git pull`，或解開新的原始碼封存檔。下列指令安裝的是該 checkout 的版本：

```bash
agy plugin uninstall dhpk
agy plugin install dist/plugin
```

移除：

```bash
agy plugin uninstall dhpk
```

probe 以 `dist/plugin` 的絕對路徑執行安裝指令。
probe 未執行：更新與移除指令。AGY 不會把 explicit-only skill 列給模型。

<a id="grok-build"></a>
<a id="native-grok"></a>

### Grok Build

這是 Grok Build 的支援的原生途徑：

```bash
grok plugin marketplace add hmj1026/dhpk
grok plugin install dhpk --trust
```

若 Claude Code 已有 `dhpk` marketplace，第一個指令會以
`Marketplace source already configured` 結束，此時只需執行第二個指令。

需要 stack modules 時，另執行 `grok plugin install dhpk-stacks --trust`。subagents 需要
0.107.0 之後的版本：已發布的 0.107.0 沒有 `.grok-plugin` manifest，不會註冊任何 dhpk agent。
若使用 checkout，改用 `grok plugin marketplace add <checkout>` 加入本機副本。此時 marketplace
以該目錄名稱命名，移除時請使用該名稱。

更新（stack modules 另執行 `grok plugin update dhpk-stacks`）：

```bash
grok plugin update dhpk
```

移除（stack modules 另執行 `grok plugin uninstall dhpk-stacks`）：

```bash
grok plugin uninstall dhpk
```

只有在 Claude Code 沒有使用 `dhpk` marketplace 的機器上，才執行
`grok plugin marketplace remove dhpk`。該指令也會從 Claude Code 的設定刪除這個 marketplace，
Claude Code 的 dhpk plugin 會因此無法載入，並顯示 `Marketplace dhpk not found`。修復方式：執行
`claude plugin marketplace add hmj1026/dhpk`。

probe 以 checkout 形式執行兩個安裝指令，再把 `grok inspect --json` 與套件比對。它不啟動
session，也不送出 prompt。probe 未執行：更新與移除指令。在 probe 之外，2026-12-25 有一個
真實 session 從 develop 套件的 marketplace 安裝派出 `dhpk:doc-reviewer`，並得到正確答案。

Grok Build 也會找到 Claude Code 安裝的 dhpk plugin；兩個副本同時存在時，使用 Grok Build
的副本。以下列指令確認 Grok Build 載入了什麼：

```bash
grok inspect
```

清單會顯示 `dhpk`（有安裝時也包含 `dhpk-stacks`）及其 skills、hooks 與 agents。

`dhpk-install grok status`（也包含在 `status --all`）回報 Grok Build 自己說它載入了什麼。
它在專案根目錄執行 `grok --version`、`grok inspect --json`，清單列有 `dhpk` 時再執行
`grok plugin list --json`，並讀取 Grok Build 回報路徑上的 manifest。dhpk 不寫入任何內容，
但 Grok Build client 被詢問時會寫入自己的 log 與快取（在空的 home 中還會寫入它的文件）。
它不啟動 session，也不需要登入。

版本取自套件的 `.grok-plugin/plugin.json`。沒有該檔案的套件（例如 0.107.0）則取自
`.claude-plugin/plugin.json`。

| 狀態或代碼 | 意義 |
| --- | --- |
| `CURRENT` | 清單中的 `dhpk` plugin 已啟用且受信任、版本與原始碼相同，且所有 agent 都已註冊 |
| `ABSENT` | Grok Build 沒有列出名為 `dhpk` 的 plugin |
| `UNAVAILABLE`（`GROK_UNAVAILABLE`） | 沒有 `grok`、是其他產品、逾時、指令失敗、回應無法讀取，或使用 `--offline`。會印出原因。不改變 `--strict` 的退出碼 |
| `PLUGIN_DISABLED`、`PLUGIN_UNTRUSTED`（drift） | Grok Build 停用了該 plugin，或不信任它 |
| `VERSION_DRIFT`（drift） | 回報路徑上的 manifest 版本與原始碼不同 |
| `AGENTS_MISSING`（drift） | Grok Build 註冊的 `dhpk:` agent 少於套件 Claude manifest 所列的數量 |

drift 的下一步取決於 `grok plugin list --json`。清單列有 `dhpk` 時，執行
`grok plugin update dhpk`。沒有時，該副本屬於 Claude Code：執行
`dhpk-install claude status`。`dhpk-install` 對 `grok` 沒有其他動作，`update --all` 只印出這一步。
若 `update --all` 更新了 Grok Build 載入的 Claude Code 副本，且沒有剩下任何問題，該列為
`CURRENT`，不印出步驟。

Grok Build 自行安裝的副本，有兩種問題的步驟不同：

- `PLUGIN_DISABLED`：執行 `grok plugin enable dhpk`。
- `PLUGIN_UNTRUSTED`：`grok plugin` 沒有信任指令。請在 Grok Build 的 `/plugins` 介面檢視該 plugin。client 的使用者指南以加上 `--trust` 重新安裝來授予信任。

`grok plugin list --json` 失敗時，狀態維持 `inspect` 的結果，下一步是該指令，摘要會指出失敗原因。

<a id="verified-upgrade-origins"></a>

## 已驗證的升級起點

2026-12-26 在用完即丟的 home 中，實際從 **0.104.1** 與 0.107.0 升級到 0.108.2。從 0.104.1 的
升級包含移除已退役的 project sync 與自訂 AGY 安裝。從更早版本升級未經驗證。

<a id="last-release-with-uninstall"></a>

## 最後可解除安裝的版本

最後能解除安裝 project sync 或自訂 AGY 安裝的版本是 **0.105.0**。本版不能。本版沒有
project sync、沒有 shell installer、沒有自訂的 AGY installer、沒有
`dhpk-install --recover`，也沒有它們的解除安裝。

若你仍有這些安裝，請用舊版自己的 checkout 執行：

<!-- retired-command: commands of the old release, run from its own checkout -->
```bash
git clone --branch v0.105.0 https://github.com/hmj1026/dhpk.git dhpk-last-uninstall
bash dhpk-last-uninstall/bin/dhpk-install --recover --project-root <dir>   # 僅在執行中斷後
bash dhpk-last-uninstall/bin/dhpk-install codex-sync uninstall --project-root <dir>
bash dhpk-last-uninstall/bin/dhpk-install cursor uninstall --project-root <dir>
node dhpk-last-uninstall/scripts/ci/install-agy-plugin.js uninstall --target <root>
```

請在專案之外 clone。`<root>` 是 plugin 目錄本身：`~/.gemini/config/plugins/dhpk`，
舊的安裝則為 `~/.gemini/antigravity-cli/plugins/dhpk`。只執行你有安裝的那幾行，接著做該 Host 的 native 步驟。自訂 AGY 安裝也可以改為備份目錄
並移走。`agy plugin install` 之前請擇一完成，因為它會不經詢問就取代該目錄。

`dhpk-install status` 將殘留 receipt `.codex/.dhpk-installed.json` 回報在
`codex-native`，`.cursor/.dhpk-installed.json` 回報在 `cursor`，各為
`RETIRED_ROUTE`。它不讀取 receipt 內容。已退役的 Cursor 套件與自訂 AGY 安裝也回報為
`RETIRED_ROUTE`。

舊版的解除安裝可能留下共享 projection。若 Host 解除安裝後 receipt
`.agents/.dhpk-installed.json` 仍在，請用本版的 checkout 執行：
`node <checkout>/scripts/ci/gen-agents-skills.js --project-root <dir> --uninstall`。
它會移除 receipt 中每個 Host 的 projection。`.claude/skills/` 內不屬於 dhpk 的 link
可能因此成為斷鏈，需手動移除。

`codex-sync` 不是 `dhpk-install` 的 surface：它的 action 與 `--recover` 以 exit status 64
結束。`cursor` 只保留 `status`；其他 action 以 `RETIRED_ROUTE` 與 exit status 2 結束。

專案的 `.codex/config.toml` 可能殘留 `config_file` 已不存在的 `[agents.<name>]` 表。
`dhpk-install status` 在 `codex-native` 以 `CODEX_ROLE_FILE_MISSING` 回報它們。請移除每個
列出的表，或還原該檔案，然後開啟新的 Codex session。dhpk 絕不編輯 `config.toml`。

<a id="last-release-with-archives"></a>

## 最後附有三個封存檔的版本

最後附有 `dhpk-agent-<version>.tar.gz`、`dhpk-cursor-<version>.tar.gz` 與
`dhpk-agy-<version>.tar.gz` 封存檔的版本是 **0.105.0**。之後的版本不建置也不附上它們。
較早版本的資產不變。已安裝的複本在它的版本上照常運作，但不會再收到更新。
Cursor 沒有受支援的 native 途徑，見[未驗證的本機套件](#native-cursor)。其他 Host 請使用 native 途徑：[Codex](#native-codex) 或
[AGY](#native-agy)。

## 受控 authenticated runner preflight

Issue #237 release evidence 必須從 exact merged commit 的 clean checkout 開始。
任何 consumer probe 前先執行有界 preflight：

```bash
node scripts/release/consumer-runtime-preflight.js \
  --root /absolute/path/to/dhpk \
  --task-id issue-237-runtime \
  --attempt-id attempt-<unique> --json
```

命令只記錄 task/attempt、source 與 target commit/tree、clean worktree、selected
surfaces、tool versions、sandbox/network status，以及 allowlisted session
file 名稱／數量。它不記錄 token、OAuth payload、cookie、private path 或任意
HOME 檔案。`PASS` 只代表 runner ready，不是 consumer-runtime proof；缺少
client 或 `bwrap` 為 `UNAVAILABLE`，缺少 allowlisted login 為 `BLOCKED`，
foreign/stale identity 則以 `IDENTITY_INVALID` 或 `FOREIGN_PREFLIGHT` 的
`BLOCKED` 表示。

Runner 應使用 disposable workspace 與明確 session source
（`DHPK_AGY_HOST_HOME`）。執行前透過 provider
login flow refresh session；不要複製 developer HOME，也不要把 credentials
放進 command arguments、logs 或 receipts。Release gate 只 probe
`claude-core` 與 `codex-native`。另外執行的 AGY probe 維持
read-only package、disposable HOME，並要求受控 bubblewrap namespace。Probe
在停用網路下執行（`--unshare-net`）；DNS/proxy 失敗分類為
`DNS_UNAVAILABLE` 或 `TRANSPORT_UNAVAILABLE`，有界 timeout output 維持
non-PASS。

受監督的順序是：先 preflight exact tree，再 deploy 同一棵 tree，驗證兩個必要
surface（`claude-core` 與 `codex-native`）的 rows，並保留 receipt。失敗時保留
receipt，只移除 receipt-owned temporary files，透過 provider refresh/revoke
session，再 rollback deployment 後重試。不可重用 dirty checkout，也不可把
preflight `PASS` 升級成 `COMPLETE`。

<a id="unified-lifecycle-cli"></a>

## Unified lifecycle CLI

`dhpk-install <surface> <action>` 是共同 lifecycle entrypoint（並提供跨 surface 的
`dhpk-install status --all`、`dhpk-install verify`）。
`<surface> verify` 是單一 surface 的 plan 與 distribution check；`dhpk-install verify`
則是跨 surface 的唯讀 consumer structural acceptance check（輸出 `dhpk.consumer-verify.v1`，
並支援 opt-in 的 `--expect-project-surfaces <list>`）。清單只接受 `claude`。`--strict` 為與 `status` 保持參數一致而接受；無論是否加上 `--strict`，`verify` 只要發現問題就會失敗。

`dhpk-install verify --upgrade-plan --project-root <dir>` 會依據 status 預覽升級步驟，
並標示必須在 Host 執行的操作。加上 `--json` 可讀取 `upgradePlan` 欄位。
步驟的 `phase` 為 `user-scope`（`cursor`、`agy-plugin`）、`host-side`（`claude`、
`codex-native`、`agent-plugin`、`grok`）或 `verify`。舊版的 `project-sync` phase 已移除。
驗證失敗時，計畫不會顯示 `READY`。違反政策時，計畫會略過該 surface 的升級步驟。
缺少指定的專案安裝也適用。只有豁免的漂移時，計畫仍顯示 `CHANGES_PENDING`，退出碼為 0。

`dhpk-install update --all [--project-root <dir>] [--dry-run] [--yes] [--json]`
未加 `--yes` 時只會預覽，效果與 `--dry-run` 相同。加上 `--yes` 後會依固定順序更新
已安裝的 surface，接著執行 `dhpk-install status --all --strict`。
`npm run setup:update` 會帶入 `--yes`。已是最新的 surface 維持 `CURRENT`，不會被改寫。
Claude 會更新套用於此專案根目錄的每一個過期 `dhpk` 與 `dhpk-stacks` 安裝（user、project、local scope），
再逐一檢查安裝版本。`--dry-run` 不做任何變更。`update --all --dry-run` 的表格會顯示
`newVersion` 與 `plannedAction`（JSON 內為 `action`），說明更新、host-owned 步驟或阻擋原因。
沒有變更的 surface 顯示 `CURRENT`。有待套用的變更不會讓 dry run 失敗。
非 dry-run 保留 `surface`、`oldVersion`、`newVersion`、`result` 欄位。未安裝的 surface
會略過；缺少 host CLI 則標記為 `UNAVAILABLE` 並繼續其餘項目。`claude` 的 `PATH` 項目、
途中的任一連結或其目標位於專案根目錄內時不會執行，空白或相對的 `PATH` 項目一律不使用；
`claude` 只存在於專案內時，Claude 列為 `BLOCKED` 與 `CLAUDE_TEXT_PROBE_FAILED`。因其他原因沒有可用的
`claude` 時，該列為 `UNAVAILABLE`，原因碼是 `CLI_NOT_FOUND` 或 `CLI_NOT_EXECUTABLE`。Host CLI 若是版本管理工具（Volta、mise 或 asdf）的 shim 也不會執行，
因為這類 shim 會依工作目錄內的檔案選擇要執行的程式：status 各列的原因為 `host-cli-version-manager-shim`，
解法是把真正 CLI 所在的目錄放在 `PATH` 中 shim 之前。此規則的專案根目錄包含 `--project-root`（或工作目錄）、包住它的儲存庫，
以及工作目錄與包住它的儲存庫；儲存庫指最外層含 `.git` 項目的目錄，家目錄或其上層只有在
`--project-root` 指名它時才算入。此規則有兩個限制：沒有 `.git` 的目錄樹只能從它的最上層目錄
辨識；agent 執行的 Skill 輔助腳本使用 agent shell 的 `PATH`。啟動的 Host CLI 取得的 `PATH` 不含空白、相對與專案根目錄內的項目，
使它自身的查找（例如 `env node`）也遵守同一規則；指令啟動的其他程式亦同。此指令絕不強行接管外來目標，
也不會傳入 `--force`。自訂的 AGY 安裝與 `dhpk-agent`、`dhpk-cursor` 套件的列為
`RETIRED` 並附移除步驟：不建置、不執行、不移除。原生 AGY 套件回報 `CURRENT`，版本較舊時為
`HOST_OWNED`。過期的 Cursor marketplace cache 只印出 host-owned 步驟供參考：
不產生列、reason code 或失敗的退出碼。
Grok Build 的 plugin 列為 `HOST_OWNED` 並附[下一步](#grok-build)：不做任何變更。reset 的處理方式相同。

`dhpk-install <surface> update --reset [--dry-run] [--yes] [--json]` 與
`dhpk-install update --all --reset [--dry-run] [--yes] [--json]` 在未加 `--yes` 或加上
`--dry-run` 時只預覽操作並列出過期快取路徑。加上 `--yes` 後，`claude`
會先原地更新，再清理過期快取，全程不解除安裝。更新失敗時保留快取，已安裝且無需變更時
回報 `CURRENT`。任何 surface 若未安裝也沒有快取，均回報 `ABSENT`。若只剩 Claude plugin
快取，則只清理快取。清理時僅會刪除路徑與 manifest 確認為 dhpk
且版本非目標版本的 cache 目錄；其他 plugin、未知目錄、symlink 或解析出 host cache root
之外的路徑一律保留或拒絕。Claude plugin cache 由所有專案共用；其他安裝仍在使用的版本
會保留並列在 `kept`。若 Claude plugin registry 無效，或更新後 Claude 仍載入舊版，則不移除任何 Claude cache。

`cursor`、`agent-plugin` 與 `agy-plugin` 的 reset 已退役（ADR-0045）：不移除任何內容，單一形式以
`RETIRED_ROUTE` 結束，`--all` 將該列回報為 `RETIRED`。

`--purge` 原是 `cursor` reset 清理 Cursor marketplace cache（`~/.cursor/plugins/cache/dhpk/`）
的 opt-in 旗標。該 reset 已退役，因此沒有任何 dhpk 指令會處理這個 cache。請在 Cursor 的
Plugins/Marketplace UI 更新或解除安裝 `dhpk` plugin，再重新載入或重新啟動 Cursor。
`--purge` 仍須搭配 `--reset`；單獨使用會以錯誤結束且不移除任何內容。

`dhpk-install verify --consumer-probe --project-root <dir> --json` 會使用呼叫端的
`PATH`（不含專案內的項目）、`HOME` 與登入狀態，對每個已設定的 Host 執行一次有時間上限的
[模型 canary](platform-installation.md#consumer-probe-canaries)。此旗標可和 `--upgrade-plan`
併用。`--offline` 適用於結構檢查。
Host CLI 會在專案根目錄執行並套用該儲存庫的 hooks 與 MCP 設定，請只在信任的 checkout 使用此旗標。

退出碼為 0 且 stdout 包含 `Available Codex skills (read-only usage catalog):` 時回報 `PASS`；退出碼為 0 且 stdout 以完整 token 列出 usage catalog 的每個公開 skill 名稱時也回報 `PASS`，用以接受 reply-language 指示翻譯過標題的 catalog。缺少可執行檔時回報 `BLOCKED`。可執行檔的 `PATH` 項目、途中的任一連結或其目標位於專案根目錄內時不會執行，空白或相對的 `PATH` 項目一律不使用：該 surface 回報 `BLOCKED` 與 `CLI_INSIDE_PROJECT`；`PATH` 中位於專案外的後續絕對路徑項目仍會使用。可執行檔若是版本管理工具（Volta、mise 或 asdf）的 shim 也不會執行：除非後續的 `PATH` 項目有真正的 CLI，否則該 surface 回報 `BLOCKED` 與 `CLI_VERSION_MANAGER_SHIM`。
`BLOCKED` 與 `DIRECTORY_NOT_TRUSTED` 表示專案根目錄不在 Git 儲存庫內，因此 Codex 拒絕啟動。請在 Git 儲存庫內執行檢查；Codex 設定中的 `trust_level` 無法解除此限制。
每個 Host 的 canary 上限為 120 秒。逾時、退出碼非 0 或缺少標記時回報 `FAIL`。`FAIL` 或 `BLOCKED` 會將 verify 退出碼提高至至少 1。
未設定的 surface 或結構檢查被阻擋時回報 `NOT_RUN`。`cursor` 與 `agent-plugin` surface 沒有可測試的 CLI，
因此已設定時回報 `NOT_RUN` 與 `NO_CLI_PROBE`，不影響結果。文字輸出會列出每個不是 `PASS` 的 surface 及其原因碼。報告包含 `consumerProbe` 摘要及
`consumerProbeSurfaces` 中各 surface 的結果，指令和有長度上限的 stdout 尾端均會遮蔽敏感資訊。

允許的 canonical surface 為 `claude`、`codex-native`、`agent-plugin`、
`cursor`、`agy-plugin` 與 `grok`。
`grok` 只有 `status`；其他動作一律以 exit status 64 結束，並列出 Grok 的指令。
`agent-plugin`、`cursor` 和 `agy-plugin` 已退役：`plan`、`verify`、`install`、`update`
與 `update --reset` 以 `RETIRED_ROUTE`（exit 2）結束，`cursor` 只保留 `status`。
`codex-sync` 與 `--recover` 已移除，以 exit status 64 結束。
傳入有歧義的裸名稱 `codex` 會以 exit `64`（`INVALID_ARGUMENT`）拒絕，並指示改用
`codex-native` 或 `dhpk-install status --all`。例如：

```bash
dhpk-install claude plan --scope project --json
dhpk-install status --all --project-root /path/to/project --strict --json
```

<a id="dhpk-install-on-path"></a>

### Marketplace 安裝後的 `dhpk-install` 與 `PATH`

`/plugin install dhpk@dhpk` 不會把 `dhpk-install` 放進 `PATH`：Claude Code plugin
cache 內的 plugin 副本沒有 `bin/` 目錄。
可執行的 CLI 只存在兩處：執行 `/plugin marketplace add hmj1026/dhpk` 後 Claude Code
保留的 marketplace checkout（預設為 `~/.claude/plugins/marketplaces/dhpk/`），以及你自己的
clone。使用前先確認該 checkout 存在：

```bash
ls ~/.claude/plugins/marketplaces/dhpk/bin/dhpk-install
```

接著擇一，只需做一次：

- 以絕對路徑呼叫：
  `bash ~/.claude/plugins/marketplaces/dhpk/bin/dhpk-install status --all --strict`。
- 連結到 `PATH`（script 會解析自身真實位置，所以連結可正常運作）：

  ```bash
  mkdir -p ~/.local/bin
  ln -s ~/.claude/plugins/marketplaces/dhpk/bin/dhpk-install ~/.local/bin/dhpk-install
  dhpk-install status --all --offline
  ```

  請確認 `~/.local/bin` 已在 `PATH` 中。

若 marketplace 是從本機路徑加入，或根本沒有 marketplace checkout，請改用自己 clone 的路徑
（`bash /path/to/dhpk/bin/dhpk-install ...`，或連結到該檔案）。marketplace checkout 由 Claude
Code 擁有，本指南不保證 Claude Code 跨版本沿用同一路徑；升級後請重新執行 `ls` 確認。
本指南其他位置的範例使用簡短的 `dhpk-install ...` 形式，並假設已完成此設定。

JSON result 會將 normalized request 綁定到具版本的
`dhpk.installation-plan.v1` identity，記錄 source version、target scope、profile、
selected stable IDs、support closure、owned roots、plan/inventory fingerprints、
preview、backup、transaction、recovery 與 rollback identity。Native surface
receipt 可嵌入對應的 `dhpk.installation-receipt.v1` identity，同時保留原生 receipt
schema。Inventory-owned `installation_contract` 是 support-tier 與 surface ×
operation matrix；`ADAPTER` 代表既有、已 characterization 的 route，不表示此
generic CLI 取得寫入權。

Plan 會將 closed projection evidence vocabulary 與 lifecycle presentation 分開。`INSTALL_PASS +
CONSUMER_BLOCKED` 不是 projection `PASS`，也不能提升 support tier。已退役的 write
以 `RETIRED_ROUTE` 結束（ADR-0045）。其他 write action 在任何 mutation 前都會回傳
`BLOCKED` 與 stable `NOT_IMPLEMENTED` diagnostic。Generic route 會持續 fail-closed，直到未來變更明確
移交 ArtifactStore write ownership；只有 adapter characterization 絕不會啟用 mutation。

舊版 Codex Sync 或 Cursor projection 不再遷移：見[最後可解除安裝的版本](#last-release-with-uninstall)，再改用該 Host 的 native 途徑（Cursor 沒有）。

<a id="dhpk-install-status"></a>

### 跨 Host 唯讀檢查（`dhpk-install status`）

`dhpk-install status --all [--project-root <dir>] [--scope <project|user|local>] [--offline] [--strict] [--json]`
（以及 `dhpk-install <surface> status [...]`）本身不寫入任何檔案
（`schema: dhpk.install-status.v1`、`mutation.performed: false`）。status 啟動的 Host client
可能寫入它自己的檔案；[Grok Build](#grok-build) 會寫入它的 log 與快取：

- **Scope 與 surface 涵蓋範圍**：檢查全部六個 canonical surface（`claude`、
  `codex-native`、`agent-plugin`、`cursor`、`agy-plugin`、[`grok`](#grok-build)）、
  `project`/`user`/`local`/`managed` scope、symlink 健康度（`BROKEN_LINK`、
  `LEGACY_MIGRATED_LINK`）、Asset Receipt（`.claude/dhpk/.dhpk-asset-receipt.json`）、
  version pins（`.claude/dhpk-versions.json`）、Cursor hash cache 漂移、AGY 候選路徑與雙層
  Duplicate Discovery。
- **Claude 雙重證據比對**：並列比對純文字 `claude plugin list`、JSON
  `claude plugin list --json` 與 `~/.claude/plugins/installed_plugins.json`，偵測並附帶
  原始 CLI 證據回報 `VERSION_DRIFT`、`SOURCE_MISMATCH` 與 `ENABLED_STATE_MISMATCH`。
  純文字輸出中 scope 為 `project` 或 `local` 的項目不帶 `projectPath`，因此只有在適用的 JSON 或
  registry 紀錄（相同 plugin id 與 scope，且 `projectPath` 包含 project root）佐證時，才會算作目前
  專案的安裝。無法歸屬的純文字紀錄會顯示 `CLAUDE_SCOPE_UNATTRIBUTED`。在受檢查的專案中執行
  `claude plugin list --json` 並確認 `projectPath` 是否吻合。此提示不影響安裝判定或退出碼。
- **Standard Agent Plugin 的使用者版本** 優先取自 `~/.cursor/plugins/local/dhpk-agent/plugin.json`，
  該檔案無法提供版本時才讀取 `~/.agents/plugins/dhpk-agent/plugin.json`。JSON 的
  `scopes.user.versionSource` 記錄實際提供版本的 manifest 和是否使用備援，`resolvedPath` 仍表示安裝位置。
- **Claude settings 可為 symlink（支援）**：user `settings.json`、專案 `.claude/settings.json` 與
  `.claude/settings.local.json` 可以是 symlink（例如指向共用 settings 檔）。目標為 4 MiB 以內的一般檔時，
  status 會穿過 link 讀取，並像一般檔一樣套用其中的 `enabledPlugins`。link 失效、link 迴圈、目標不是一般檔、
  目標超過大小上限或 JSON 無效時，回報 `INVALID_CLAUDE_SETTINGS`，訊息會指出原因。receipt、
  `installed_plugins.json` 與 `known_marketplaces.json` 不穿過 link：該處的 symlink 仍會被拒絕。
- **`--offline` 與即時探測**：`--offline` 會略過即時 Host CLI 探測，使其狀態維持
  `NOT_RUN`（`reason: 'offline'`）。找不到 CLI 時回報 `CLI_NOT_INSTALLED`；探測失敗或
  無法解析則回報 `PROBE_FAILED`／`CLAUDE_TEXT_PROBE_FAILED`／`CLAUDE_JSON_PROBE_FAILED`／
  `CODEX_PROBE_FAILED`，絕不把失敗誤判為 `PASS`。
- **Codex 探測逾時**：`codex-native` status 的 `codex plugin list --json --marketplace dhpk` 探測的
  時間預算預設 30 秒。
  `--marketplace dhpk` 讓 Codex 不必先下載遠端 plugin catalog；該快取超過 3 小時後，
  重新下載可能需要數分鐘。以
  `DHPK_CODEX_PROBE_TIMEOUT_MS`（毫秒）或 `DHPK_CODEX_PROBE_TIMEOUT_SECONDS`（秒）調整；
  兩者同時設定時毫秒優先；僅接受純十進位且不超過 1 小時（3600000 毫秒）的值，零、負數、非數字、十六進位、指數寫法或超過上限則退回預設值。探測超過預算時回報不阻擋的
  `CODEX_PROBE_TIMEOUT` 警告。有 registry 紀錄時仍依紀錄判定。
  沒有紀錄時，`codex-native` 為 `UNAVAILABLE`，計入 `summary.counts.unavailable`。
  消費端探測會略過它。只有此警告時，`status --strict` 和 `verify` 都回傳 `0`。
- **Codex marketplace snapshot 損壞**：更新中斷可能讓 `dhpk` snapshot 缺少 manifest
  （openai/codex#58095）。status 會回報 `CODEX_MARKETPLACE_SNAPSHOT_INVALID`。
  沒有 `dhpk@dhpk` 紀錄時，它是警告，`codex-native` 為 `UNAVAILABLE`。
  使用者或專案的 `config.toml` 或 `installed_plugins.json` 列有 `dhpk@dhpk`，
  或其中某個檔案無法讀取時，它會阻擋。請執行 `codex plugin marketplace upgrade dhpk`。
- Claude 的 `VERSION_DRIFT` 在 `versionSources` 列出版本和路徑。
  若 Claude 讀取最新資料夾，只有 registry 或快取落後，
  `verify` 會將 `REGISTRY_BEHIND_FOLDER` 列入 `pendingConsumerActions`。
  只有此項時回傳 `0`。`STALE_CACHE` 仍回傳 `1`。兩者都需手動執行
  `/plugin marketplace update dhpk`。`status --strict` 仍回報漂移。
  `NEWER_THAN_SOURCE` 表示 Claude 載入的版本較新。`verify` 回傳 `1`。請更新 dhpk 原始碼。
- **殘留的 project sync**：receipt `.codex/.dhpk-installed.json` 回報在 `codex-native`，
  `.cursor/.dhpk-installed.json` 回報在 `cursor`，各為一個漂移診斷 `RETIRED_ROUTE`。
  status 不讀取 receipt、不執行任何 installer，也不複製專案。
- **Exit codes**：預設執行以 `0` 結束（無效參數如裸 `codex` 回傳 `64`）。指令本身執行失敗時，預設執行也會回傳 `2`。加上 `--strict`
  時，無診斷且為 `CURRENT`/`ABSENT` 回傳 `0`；存在漂移診斷（`VERSION_DRIFT`、
  `SOURCE_MISMATCH`、`ENABLED_STATE_MISMATCH`、`CACHE_DRIFT`（`claude`）、
  `DUPLICATE_DISCOVERY`、`BROKEN_LINK`、`LEGACY_MIGRATED_LINK`、
  `ASSET_RECEIPT_STALE`、`VERSION_PIN_MISMATCH`、`PROJECTION_BESIDE_NATIVE`、`CODEX_ROLE_FILE_MISSING`）回傳 `1`；存在阻擋診斷（邊界阻擋、探測失敗、
  無效 registry 或 receipt、`AMBIGUOUS_TARGETS`）回傳 `2`。`cursor` 的 `CACHE_DRIFT` 是 notice：
  只有它時仍回傳 `0`，文字輸出會印出處理步驟。
- **Claude 重複的修復建議**：Claude 的 `DUPLICATE_DISCOVERY` 會依類別列出受影響的 identity，並在 Claude surface 與彙總的 `--all` 結果加入結構化 `remediation[]`。receipt-owned 的專案 binding 與已啟用的 plugin skill 並存時，會得到唯讀 preview 指令與 apply 指令，由 package 內的 `scripts/claude-duplicate-remediation.js` 執行檔承接。preview 為 `node <package-root>/scripts/claude-duplicate-remediation.js --project-root <dir> --preview --json`；apply 改為加上 `--apply`。plugin 項目保留，只撤回 receipt-owned 的 Claude link，共用內容與 Codex、Cursor、AGY 的 binding 不變。該執行檔及其本地 require closure 隨 Repository Marketplace 的 Full/core package 發布，不加入純指引的 Directory Plugin。plugin catalog 無法讀取時，summary 會指向下方的 `CLAUDE_PLUGIN_STATE_UNKNOWN` 復原步驟。dhpk 不擁有的項目或兩個重疊的 plugin 則得到 `command: null` 的 `manual-inspection` 項目；status 不會提供刪除使用者內容的指令。

<a id="dhpk-install-status-remediation"></a>

#### Status 修復建議對照表

status 結果中每個 `DRIFT`、`STALE` 或 `BLOCKED` 的 surface，至少帶一個 `remediation[]` 項目
（共用項目形狀：`kind`、`summary`、`command`）。`--all` 結果中每個項目只出現一次；`CURRENT` 或
`ABSENT` 的 surface 維持 `remediation: []`，`cursor` 的 `CACHE_DRIFT` notice 除外。項目只指出下一步：一個現在可用的指令，或一個文件章節；
不會指向安裝器以 `NOT_IMPLEMENTED` 拒絕的指令，也不會說明狀態為何發生。status 診斷碼若沒有對應，
守門測試會失敗（`scripts/lib/dhpk-install-status-remediation.js`）。

| 診斷碼 | 項目中的下一步 |
| --- | --- |
| `VERSION_DRIFT`、`CACHE_DRIFT`（`claude`） | `NEWER_THAN_SOURCE` 時請更新 dhpk 原始碼。其他情況請在 Claude Code 執行 `/plugin marketplace update dhpk`，再執行 `/reload-plugins`。若 drift 仍在，對診斷指出的每個 plugin 執行 `claude plugin update <plugin>@dhpk` 並重新啟動 Claude Code，然後重跑 status。`dhpk-install claude update` 只在搭配 `--reset` 時啟用 |
| `CACHE_DRIFT`（`cursor`） | 屬於 notice：不改變狀態或退出碼。dhpk 無法更新或移除 Cursor 的 marketplace cache（`~/.cursor/plugins/cache/dhpk/`）。請在 Cursor 的 Plugins/Marketplace UI 更新或解除安裝 `dhpk` marketplace plugin，再重新載入或重新啟動 Cursor，然後重跑 status |
| `VERSION_DRIFT`（`cursor`，user scope） | 手動替換本機 `dhpk` 套件（[未驗證的步驟](#native-cursor)） |
| `VERSION_DRIFT`（`agy-plugin`，原生套件） | 替換原生套件（[步驟](#native-agy)） |
| `RETIRED_ROUTE`（`agy-plugin`、`agent-plugin`、`cursor` user scope） | AGY：備份目錄並移走，或使用[最後可解除安裝的版本](#last-release-with-uninstall)；再做[原生步驟](#native-agy)。Cursor：[手動移除已退役套件](#cursor-local-package-upgrade)；沒有受支援的 native 途徑，見[未驗證的本機套件](#native-cursor) |
| `VERSION_DRIFT`（其他 surface）、`CACHE_DRIFT`（其他 surface） | 該 surface 在[跨 Host 安裝與驗證矩陣](#cross-host-installation-matrix)「Update / remove」欄的更新途徑，然後重跑 status |
| `SOURCE_MISMATCH`、`ENABLED_STATE_MISMATCH` | 比對報告中的原始證據（見 [status](#dhpk-install-status)），然後重跑 status |
| `RETIRED_ROUTE`（`codex-native`、`cursor` project scope） | 殘留的 project sync receipt。本版不能解除安裝；使用[最後可解除安裝的版本](#last-release-with-uninstall)，再做該 Host 的 native 步驟（Cursor 沒有） |
| `PLUGIN_DISABLED`、`PLUGIN_UNTRUSTED`、`AGENTS_MISSING`、`VERSION_DRIFT`（`grok`） | 副本由 Grok Build 安裝時：執行 `grok plugin update dhpk`；停用的 plugin 執行 `grok plugin enable dhpk`；不受信任的 plugin 使用它的 `/plugins` 介面。否則執行 `dhpk-install claude status`（[Grok Build](#grok-build)） |
| `SURFACE_STALE` | 不回報：原本回報它的途徑都已退役 |
| `PROJECTION_BESIDE_NATIVE`（`codex-native`、`cursor`、`agy-plugin`） | 共享 projection 與 native 套件都把 dhpk 交付給該 Host。`node <checkout>/scripts/ci/gen-agents-skills.js --project-root <dir> --uninstall` 會移除 receipt 中每個 Host 的 projection。binding 無法讀取時，見英文版的 [Recover receipt-owned shared skills](platform-installation.md#recover-receipt-owned-shared-skills) |
| `DUPLICATE_DISCOVERY` | Claude：「Claude 重複的修復建議」所述項目；Codex（`codex-native`）：`check-duplicate-discovery.js --host codex`（[檢查 Codex 重複 discovery](#檢查-codex-重複-discovery)），只保留一條啟用路徑；Claude 的項目連到 [Duplicate Discovery](#duplicate-discovery-diagnostics) |
| `CLAUDE_TEXT_PROBE_FAILED`、`CLAUDE_JSON_PROBE_FAILED`、`CLAUDE_JSON_PROBE_UNPARSEABLE` | 先用 `command -v claude` 確認它不是專案內的檔案，再於專案目錄執行 `claude plugin list` 或 `claude plugin list --json` 查看錯誤；`--offline` 會略過即時探測 |
| `CODEX_PROBE_FAILED`、`CODEX_PROBE_UNPARSEABLE` | 在專案目錄執行 `codex plugin list --json --marketplace dhpk` 或 `codex debug prompt-input` 查看錯誤 |
| `CODEX_MARKETPLACE_SNAPSHOT_INVALID` | 執行 `codex plugin marketplace upgrade dhpk`。不需要 native plugin 時，`codex plugin marketplace remove dhpk` 會移除殘留的 marketplace |
| `CODEX_ROLE_FILE_MISSING` | 在專案的 `.codex/config.toml` 移除每個列出的 `[agents.<name>]` 表，或還原其角色檔；然後開啟新的 Codex session。dhpk 絕不編輯 `config.toml` |
| `INVALID_CLAUDE_REGISTRY`、`INVALID_CLAUDE_SETTINGS`、`INVALID_CODEX_PLUGIN_REGISTRY` | 檢查診斷中指出的檔案並自行修正或還原；status 不會改寫它 |
| `BROKEN_LINK`、`LEGACY_MIGRATED_LINK` | 檢查診斷中指出的連結；status 不會修復連結 |
| `INVALID_VERSION_PIN`、`VERSION_PIN_MISMATCH` | 檢查 `.claude/dhpk-versions.json`（[Install troubleshooting](basic-operations.md#install-troubleshooting)） |
| `INVALID_ASSET_RECEIPT`、`ASSET_RECEIPT_STALE` | 檢查 receipt；receipt 過期時先預覽 `install-assets.sh ... --plan --json`（[Asset Receipt](#claude-專案資產安裝程式與獨立-asset-receipt)） |
| `AMBIGUOUS_TARGETS`、`FOREIGN_CHECKOUT`、`INVALID_RECEIPT`、`MODIFIED_MANAGED`、`LEGACY_UNBOUND`（`agy-plugin`） | 自行檢查目標。本版不移除任何 AGY 目標（[AGY install-path contract](#agy-install-path-contract)） |
| 其他任何 `drift` 或 `blocked` code | 依本表處理回報的 finding，再重跑 status |

<a id="claude-plugin-cache-orphaned"></a>

### Claude plugin cache 與 orphaned 版本

`~/.claude/plugins/cache` 由 Claude Code 擁有。更新後它會在其中保留先前的 dhpk 版本，
因此 status JSON 的 `claude.caches` 可能列出許多版本目錄。每個項目含 `package`、
`version`、`path`、`orphaned` 與 `stale`：

- `orphaned: true` 表示該目錄含 `.orphaned_at` marker。該 marker 由 Claude Code 寫入，
  不是 dhpk；代表該版本已不再 active。
- `stale: true` 表示該 cache 版本不符合任何 active 安裝，也不是 source 版本。
  active 安裝指任一專案中的安裝。

| `orphaned` | `stale` | 意義 |
|---|---|---|
| `false` | `false` | 任一專案已安裝的版本，或目前 source 版本。 |
| `true` | `true` | Claude Code 已淘汰的舊版本。僅供參考：不會產生 `CACHE_DRIFT`、不改變 surface 狀態，也不屬於 `DUPLICATE_DISCOVERY` 路徑。 |
| `false` | `true` | 真正的 `CACHE_DRIFT`：沒有任何專案安裝該 cache 版本，且未被標記為已淘汰。 |

當沒有任何 Claude Code session 仍在使用該版本時，移除 orphaned 目錄是安全的。若要由 dhpk
協助清除過期、確認為 dhpk-owned 且沒有其他安裝使用的 Claude cache 目錄，可執行
`dhpk-install claude update --reset --yes`（先不加 `--yes` 或加 `--dry-run` 預覽）；
也可透過 Claude Code 移除，或關閉所有 Claude Code session 後手動移除。若要升級到目前版本，
使用支援的更新路徑：`/plugin marketplace update dhpk`，再 `/reload-plugins`（見 [Surface matrix](#surface-matrix)）。

<a id="plan-json-boundary-remediation"></a>

### 結構化 `--plan --json` 邊界修復建議

<!-- retired-command: names the refusal that uses this envelope -->
已退役的 `cursor`、`agent-plugin` 與 `agy-plugin` action 的 `RETIRED_ROUTE` 拒絕
使用同一份 fail-closed 邊界輸出信封（`scripts/lib/plan-boundary-envelope.js`）：

- **Verdict 與 exit codes**：`READY`（exit `0`）、`CHANGES_PENDING`（exit `1`）、
  `BLOCKED`（exit `2`，且專案檔案位元組完全維持不變）。
- **信封欄位**：`verdict`、`reasonCode`、`receiptVersion`、`journalVersion`、
  `affectedPaths`、`remediation[]`（每筆含 `kind`、`summary`、`command`、
  `transitionVersion`、`releasesEntries`），以及觸發 fail-closed 阻擋時的 `blockers[]`。
- **舊版共用紀錄**：shared projection 只讀 `tree-merkle-v1` fingerprint。以 dhpk 0.69.x
  執行一次 install 或 update 可改寫較舊的紀錄。0.72 或 0.73 installer 留下的 held
  transaction 只能由 dhpk 0.74.x 復原。

<a id="install-history"></a>

### Install History JSONL

各生命週期入口（`dhpk-install`、`install-assets.sh` 與
`install.sh`）每次執行會附加一筆去識別化 JSONL 紀錄（`schema: dhpk.install-history.v1`）：

- **預設路徑**：`$XDG_STATE_HOME/dhpk/install-history.jsonl`；未設定
  `XDG_STATE_HOME` 時為 `~/.local/state/dhpk/install-history.jsonl`。
- **環境變數**：
  - `DHPK_INSTALL_HISTORY_FILE`：覆寫 JSONL 輸出檔案路徑。
  - `DHPK_NO_INSTALL_HISTORY=1`（或 `true`）：停用 Install History 紀錄。
  - `DHPK_INSTALL_HISTORY_DELEGATED=1`：內部去重複旗標。自行記錄該次執行的呼叫端會設定它，
    因此一次呼叫只寫一筆紀錄。
- **去識別化與失敗契約**：將 `projectRoot` 雜湊為 `projectId: "sha256:..."`，遮罩家目錄
  前綴、使用者名稱、憑證與 token，絕不寫入原始專案路徑或密鑰。寫入為 best-effort、失敗僅
  警告（印出已遮罩的 warning 到 stderr，絕不改變指令 exit code）。Install History 不擁有任何
  專案檔案，也絕不取代 Projection Journal 作為崩潰復原依據。

### Cutover 計畫與 owned-path recovery

本指南是 installation operating SSOT。[Host runtime follow-up disposition](contracts/host-runtime-followup-disposition.md)
擁有歷史 T-1–T-4 disposition 與目前 conditional native-runtime policy。已接受的 owner：
[distribution surface governance](../openspec/specs/distribution-surface-governance/spec.md)、
[distribution projection contract](../openspec/specs/distribution-projection-contract/spec.md)，
以及 [skill retirement migration](../openspec/specs/skill-retirement-migration/spec.md)。

1. **指定單一目標。** 每次 apply 前記錄 consumer project、target surface/Host、
   predecessor route 與 successor exact artifact。
2. **綁定 plan。** 記錄 source commit/tree/version、artifact digest、inventory revision、
   profile、selected stable IDs、Host configuration、receipt schema/current digest、
   owned roots；逐 path 記錄 previous/current/expected fingerprints 與 action。缺少事實
   用 `null` 加 `UNAVAILABLE`；不可由 package generation 或 default 推測。
3. **以既有 adapter 驗證 destination ownership。** Generic
   `dhpk-install <surface> plan` 僅代表 selection/request，不證明已安裝路徑 ownership。
   檢查共享的 `.agents/.dhpk-installed.json` receipt 與 Host bindings。殘留的 project sync
   或自訂 AGY 安裝，見[最後可解除安裝的版本](#last-release-with-uninstall)。預設
   `node scripts/ci/gen-agents-skills.js` 會寫入，不能當 plan。Generic writes 維持
   `BLOCKED` / `NOT_IMPLEMENTED`；不要發明 flags。
4. **逐一分類目標路徑。**
   - 未變更且 receipt-owned：僅限獨立核准的 action。
   - 已修改但 receipt-owned：保留並回報 path conflict。
   - unowned、foreign 或 orphaned：保留，不 adoption。
   - retargeted symlink、malformed receipt 或 ownership ambiguous：fail closed。
   Source、destination、candidate、receipt 或 path identity 在 plan 後變更即使 plan
   失效，必須重做。AGY canonical
   與 legacy targets 同時符合時，停止並回報 `BLOCKED` / `AMBIGUOUS_TARGETS`。
   Collision decision 僅適用於明確列出的路徑。
5. **記錄授權操作與 recovery。** Installed transition 必須等待 successor publication、
   適用的 exact-artifact consumer acceptance 與具名 path 的獨立 apply 核准；才可備份
   核准的 receipt-owned content，再記錄 receipt/path identities、exact transaction、
   named paths、expected actions 與 changed paths。部分失敗時，只能由 adapter journal
   還原已證明屬於該 transaction 的路徑；保留 foreign 或新修改內容。ownership 無法
   證明時停止並交由人工 recovery。
6. **依序完成 cutover 驗收。** 先產生 deterministic source plan。只有發現 unowned
   behavior gap 時，才實作該 gap 並以 disposable fixtures 驗證 path states；否則沿用
   既有 adapter，不新增 code。發布 successor 後，對每個
   相關 consumer 安裝並驗收 exact artifact，確認 discovery 預期且唯一。移除一個 Host
   binding 後，共享 content 與其餘 Host discovery 必須保留。只有具名 routes 與剩餘
   consumers/references 已盤點、適用 consumers 通過、deprecation window 與 recovery
   path 已記錄、且另有 retirement 核准後，才 retire。

Codex 的 active project/native overlap 必須因
duplicate discovery 停止。Cursor native components 與 portable Agent Plugin 保有
各自 owner；某 surface 的 plan 不會授權另一 surface 的 writes。

Native runtime evidence 僅適用於具名 integration、受影響的 loader/role/tool mapping、
activation defect 或明確
native-acceptance request；package 不代表 native runtime evidence。本流程不授予
apply、publication 或 retirement 權限，也不宣稱 cutover 已執行。

### Standalone 與 common 選取

新安裝使用 inventory-owned `common` 集合；公開 publication `--profile` 旗標會被拒絕。standalone
request 是另一條獨立邊界：

```bash
dhpk-install codex-native plan --scope project --standalone flow-guide --json
node scripts/ci/gen-claude-profile-bundles.js --standalone flow-guide --plan
```

`--standalone` 接受 stable ID 或 public skill name，可重複指定，重複值會被正規化；
不能與 `--profile` 或 additive `--skill` overlay 併用。Standalone plan 會記錄
requested IDs、emitted public names、supporting/runtime closure、unavailable
capabilities 與 selection fingerprint。`required_core_ids` 只適用於 profile，因此
standalone skill 不會偷偷安裝 core set。缺少、已退役、互相衝突、循環或無法解析的
dependency 一律 fail closed。runtime-only support 只記錄為 support metadata，
不會被發布成 public skill。

## Unified distribution CLI

`bin/dhpk distribution openai-submission <operation>` 從公開 catalog 建立一份完整的
skills-only candidate。operation 為 `generate`、`validate` 與 `verify`。每個 JSON
result 都記錄 structural evidence；除非另行執行 client probe，否則回傳
`runtime: NOT_RUN`。Manifest、checkout 外輸出目錄、receipt 檢查與 submission gate 見
[OpenAI submission guide](./openai-submission.zh-TW.md)。

`agent-plugin`、`cursor-plugin`、`agy-plugin` 與 `codex-native` 的每個 operation 都以
exit status 64 結束，並指出 native 途徑，或說明 Cursor 沒有（ADR-0045）。請使用 [Codex](#native-codex)
或 [AGY](#native-agy) 的途徑；Cursor 見[未驗證的本機套件](#native-cursor)。

Published Package 會 commit：Full Plugin（`dhpk`）與 `dhpk-stacks` 位於
`dist/claude-marketplace/`，純指引的 Directory Plugin（`dhpk-lite`）位於
`dist/claude-directory/package/`，Public Plugin 位於 `dist/plugin/`。
repository build（`npm run build`）寫入 `dist/plugin/`。Directory submission
在 checkout 外建置，repository 不追蹤它。

## OpenAI skills-only Public Plugin

Codex 與 ChatGPT Work 共用的公開 Plugins Directory 是預定日常使用 route。DHPK
listing 目前只是 submission candidate，狀態為 `NOT_PUBLISHED`，尚不能從該目錄安裝。
核准 listing 出現後，請在產品 Plugins Directory 選擇 DHPK，透過產品 plugin manager
安裝；移除時也使用同一個 manager。開始記錄 workflow evidence 前，請開啟新的對話。

Codex CLI 的 `codex plugin add` 與 `codex plugin remove` 管理已設定 marketplace
中的 plugin。對此 repository 而言，local/repository marketplace 僅供開發與測試，不會
發布或取代公開 listing。既有安裝的一次性 migration/cutover executor 尚未交付。套件驗證
與 release gate 見 [OpenAI submission guide](./openai-submission.zh-TW.md)。

## 檢查 Codex 重複 discovery

殘留的 project sync 與 native plugin 不可同時啟用，否則同一個 public skill name 可能顯示
兩次。

<a id="duplicate-discovery-diagnostics"></a>

### 跨 Host 雙層 Duplicate Discovery 診斷（`check-duplicate-discovery.js`）

針對 Codex 與 Claude 執行共用的雙層 Duplicate Discovery 診斷（`schema: dhpk.duplicate-discovery.v1`）：

```bash
node "$DHPK_ROOT/scripts/ci/check-duplicate-discovery.js" \
  --project-root "$PWD" \
  --host all
```

- **Baseline 層**：唯讀掃描檔案系統、receipt（`.agents/.dhpk-installed.json`、`.agents/skills/.dhpk-projection.json`、`.codex/.dhpk-installed.json`、`.claude/.dhpk-installed.json`）與已啟用 plugin，依 `ownershipClass`（`plugin`、`receipt-owned`、`third-party`、`unmanaged`）分類；`--offline` 時仍獨立產生 `PASS` 或 `DUPLICATE`。
  Claude baseline 只掃描 Claude Code 實際載入的位置：使用者（`~/.claude/skills`）與專案（`.claude/skills`）的 Claude skill 目錄，以及已啟用 plugin 的 skill 根目錄。shared projection（`.agents/skills`）、專案 sibling artifact 樹（`.agents/claude-skills`）與使用者層 shared 樹（`~/.agents/skills`）都不是 Claude 的 skill 位置，因此不掃描；共用內容只會經由 Claude skill 目錄中的 Host Binding 連結被計入。解析到同一個實體目錄的路徑會合併為一筆（保留排序後的第一個路徑），因此同一個 skill 的 symlink 別名不算重複；plugin 項目永遠不與非 plugin 項目合併。
- **Live 層**：執行即時 Host CLI 探測（Codex 使用 `codex debug prompt-input`，Claude 使用 `claude plugin list --json`），獨立輸出 `PASS`、`DUPLICATE`、`NOT_RUN`（`--offline`）或 `UNAVAILABLE`（`host-cli-missing`、`host-cli-timeout`、`host-cli-failed`、`host-cli-unparseable`）。兩層判定互不覆寫。
- **擁有權分流（兩層皆適用）**：同名群組只有在牽涉 dhpk capability 時才算 dhpk drift（列於 `duplicates`、verdict 為 `DUPLICATE`、產生 `DUPLICATE_DISCOVERY` diagnostic）：Skill Identity 在 dhpk distribution inventory 中，或任一項目為 `plugin`、`receipt-owned`，或是 inventory skill 的 `unmanaged` 副本。僅由 third-party 或 Host system 項目組成的群組改列於 `foreignCollisions`，附上每個路徑、`ownershipClass` 與 scope，以及 `managedByDhpk: false` 和「請自行移除或改名其中一份」的指引；它不改變 verdict、不產生 diagnostic、不改變 surface 狀態或 exit code，dhpk 也不會編輯或刪除這些項目。Live 項目的 `ownershipClass` 與 scope 取自路徑相同的 baseline 項目；位於 Codex system 根目錄（`<codex-home>/skills/.system`）的項目為 `host-system`，對不上任何路徑者維持 `null`。
- **Exit codes**：無重複為 `0`，任一 Host 的 `baseline` 或 `live` 為 `DUPLICATE` 時回傳 `1`，參數錯誤回傳 `2`。`dhpk-install status` 也會內嵌此報告。

針對 Codex provider 專屬的 `check-codex-discovery.js` 檢查，可先設定 `DHPK_ROOT`
為 source checkout，再從 consumer project root 執行下列唯讀檢查：

```bash
node "$DHPK_ROOT/scripts/ci/check-codex-discovery.js" \
  --repo-root "$DHPK_ROOT" \
  --project-root "$PWD" \
  --native-root "$DHPK_ROOT/dist/plugin"
```

Report 會把 artifact integrity 與 runtime activation 分開判定。`--native-root`
只提供 package/artifact 證據——單純出現在該路徑下的 source checkout 或
generated artifact，本身並不代表已啟用的 runtime provider。fingerprint
相同且 provenance 有效時，`integrityVerdict: PASS` 仍可能成立；stale、unowned
或 conflicting artifact 則依既有 integrity 規則處理。另一方面，只有當 project
與 native surface 暴露相同的 invokable public name **且** `codex plugin list
--json --marketplace dhpk` 回報 `dhpk@dhpk` 為 enabled 時，runtime verdict 才會是
`BLOCKED`，並帶有 `reasonCode: DUPLICATE_CODEX_PROVIDER`，即使 fingerprint
相同也一樣。`duplicateInvokableNames` 會列出受影響名稱；non-invokable
support package 不列入。Precedence 不能把重疊的 invokable name 變成 runtime
`WARN` 或 `PASS`。

`activation` 欄位會回報 native plugin 啟用狀態的判定方式：`status` 為
`NOT_INSTALLED`、`UNAVAILABLE`、`AVAILABLE`、`DISABLED`、`ENABLED`、
`INACTIVE`（最後者僅在明確傳入 `--native-activation inactive` override 時出現，
即時探測不會回傳此值）其中之一，
`source` 則是 `codex-plugin-list`（預設，即時探測）或 `override`（明確傳入
`--native-activation`）。若存在重疊名稱但 native plugin 未啟用，會改列在
`inactiveDuplicateInvokableNames`，runtime verdict 維持 `PASS`。若無法判定
activation（`activation.status: UNAVAILABLE`，例如 Codex 無法連線或
`plugin list` 輸出無法解析）且存在 inactive 的重疊名稱，command 會回報
`verdict: WARN` 與 `reasonCode: CODEX_ACTIVATION_UNKNOWN`——這是提醒手動確認
activation 的非阻擋訊號，既不是誤擋、也不是靜默放行。可傳入
`--native-activation enabled|inactive` 明確選擇 runtime 判定（例如在 CI 中
不呼叫真實 `codex` CLI）；預設的 `--native-activation auto` 會執行即時探測。

如果 CLI 無法計算某個 provider 的 fingerprint，會回傳結構化 JSON，且包含
`verdict: BLOCKED`、`integrityVerdict: BLOCKED` 與
`reasonCode: CODEX_PROVIDER_FINGERPRINT_ERROR`。受影響的 provider 及其
fingerprint error 會列在 `invalidProviders` 中；report 不會臆造 fingerprint。
這是 policy failure，`exit 1`（status 1），不是 `exit 2` 的 usage/error 路徑。
`nextAction` 欄位會說明 `--update` 只適用於 receipt-owned entries；unowned
entries 必須人工檢查、修復或移除。這不表示 `--update` 會清理 unowned links。

這個 command 只回報證據，不會刪除 projection、cache 或 host registration。
Remediation 由人決定。project sync 已移除（ADR-0045），因此保留 native plugin，
並以[最後可解除安裝的版本](#last-release-with-uninstall)移除
project-local projection；不要刪除整個 `.codex/` 目錄。

## Standard Agent Plugin

`dhpk-agent` 的本機安裝已退役（ADR-0045）。不要安裝；請使用 [AGY](#native-agy) 的 native
途徑；Cursor 沒有，見[未驗證的本機套件](#native-cursor)。本版沒有任何指令建置此套件。見
[最後附有封存檔的版本](#last-release-with-archives)。

## Project-local `.agents/skills` 相容投影

Cursor 官方文件定義 `.agents/skills/<name>/SKILL.md`；Antigravity CLI 官方文件
則定義在 `.agents/skills/` 直接放入 markdown skill file。dhpk 由唯一的
canonical `skills/` source 產生兩種 shape。這個 generated tree 只負責 skills，
不是通用的 agent 或 rule 設定根目錄。

官方依據：[Cursor Skills](https://cursor.com/cn/docs/skills)、
[Antigravity Plugins & skills](https://antigravity.google/docs/cli/plugins/)、
[Codex project guidance](https://learn.chatgpt.com/docs/agent-configuration/agents-md)、
[Codex rules](https://learn.chatgpt.com/docs/agent-configuration/rules) 與
[Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)。

不帶參數的路徑仍是 checkout 內 `.agents/skills/` 的 compatibility wrapper：

```bash
node scripts/ci/gen-agents-skills.js
node scripts/ci/validate-agents-skills.js
```

若 canonical skill bytes 已變更，預設 generator 會在 stale projection 停止。檢視
source diff 後，必須明確授權更新：

```bash
node scripts/ci/gen-agents-skills.js --update
```

若 consumer project 位於 checkout 外，請使用 compiler-owned project 路徑。單一
project-level receipt 管理 shared artifact 與所有 Host binding：

```bash
DHPK_ROOT=/absolute/path/to/dhpk
PROJECT_ROOT=/absolute/path/to/consumer
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --source-root "$DHPK_ROOT" \
  --project-root "$PROJECT_ROOT" \
  --profile portable-core \
  --host claude --host codex --host cursor --host agy
node "$DHPK_ROOT/scripts/ci/validate-agents-skills.js" \
  --repo-root "$DHPK_ROOT" \
  --source-root "$DHPK_ROOT" \
  --project-root "$PROJECT_ROOT"
```

這條路徑會在 `$PROJECT_ROOT/.agents/skills/` materialize 實體
`<name>/SKILL.md` portable package，並在 `$PROJECT_ROOT/.agents/claude-skills/`
產生 receipt-owned Claude package；AGY 則在 `$PROJECT_ROOT/.agents/skills/`
取得 `<name>.md` direct-file。唯一的 schema-v3 lifecycle receipt
`$PROJECT_ROOT/.agents/.dhpk-installed.json` 管理兩棵 tree 與所有 Host binding。
Claude discovery 使用 receipt-owned `.claude/skills/<name>` symlink 指向結構化的
Claude sibling；Codex 依 [ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md)
直接從 `.agents/skills/` 探索實體 portable tree（此路徑也會為每個 skill 保留一個
receipt-owned `.codex/skills/<name>` link，Codex 對連結的 skill 只列出一次），而
Cursor 保留 [ADR-0023](adr/0023-native-installers-delegate-skills-to-the-shared-projection.md)
的 Consumer Evidence 閘門並使用指向實體 portable tree 的 symlink。Portable tree
將 metadata value 保持為字串；Claude sibling 保留
structured metadata value。`.agents/skills/.dhpk-projection.json` 若存在只是一份
generated manifest。AGY 使用內嵌 direct-file body；generated instruction 不會指回
source checkout。

若 consumer project 以目錄層級 symlink（`.claude/skills -> ../.agents/skills`）
暴露整個 managed root（`$PROJECT_ROOT/.agents/skills/`），該 alias 已讓 Claude 看見所有投影 skill，請從參數中移除
`--host claude`。若保留 `--host claude`，generator 會以 `MANAGED_ROOT_ALIAS`
fail-closed 拒絕，因為逐 skill binding 會穿過 alias 寫進 managed artifact；要讓
dhpk 擁有逐 skill binding，請改用實體 `.claude/skills/` 目錄。

若 source 有經審查的變更，加入 `--update`。若既有 artifact 沒有 lifecycle receipt，
必須明確採用或修復：

```bash
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --source-root "$DHPK_ROOT" --project-root "$PROJECT_ROOT" \
  --profile portable-core --adopt --update
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --project-root "$PROJECT_ROOT" --rollback
node "$DHPK_ROOT/scripts/ci/gen-agents-skills.js" \
  --project-root "$PROJECT_ROOT" --uninstall
```

`legacy-unbound` 會保持 artifact 不變，直到 `--adopt` 或 `--repair` 證明 ownership。
更新會保留 unmanaged entries，並拒絕改動過的 receipt-owned files；移除一個 Host
只移除它的 Claude adapter，仍保留其他 Host 使用的 shared content。結構
`PASS` 不等於 consumer runtime discovery；每個 Host 必須分開記錄 `PASS`、`NOT_RUN`、
`UNAVAILABLE`、`NOT_CONFIGURED`、`BLOCKED` 或 `SKIP_INCOMPATIBLE`。針對 exact external
artifact，可用 `--platform claude-project` 與 `--platform agy-project` 執行 bounded
project probe。Codex 的官方位置仍是
`.codex/agents/*.toml` 與 `.codex/rules/*.rules`（project guidance 使用
`AGENTS.md`／設定的 fallback filename）。Cursor agent/rule 仍在
`.cursor/agents/` 與 `.cursor/rules/`；AGY plugin agent/rule 仍在已安裝的 AGY
plugin package 內。這些 platform-native projection 仍由 canonical `agents/` 與
`rules/` 產生。

### Claude plugin 與 project binding

官方 Claude plugin `dhpk@dhpk` 對該專案已啟用、且它的 package catalog 提供某個已選取的
Skill Identity 時，專案不得再發佈重複的 `.claude/skills/<name>` binding
（[ADR-0039](adr/0039-claude-plugin-provision-gates-project-bindings.md)）。
`gen-agents-skills.js` 會在專案根目錄執行 `claude plugin list --json`，再用 Host 回報的
安裝根目錄中的 catalog（`provenance.json`，plugin 0.69.0 以上）比對 stable ID。共用的
`.agents/skills`、`.agents/claude-skills` sibling、receipt 的選取集合，以及 Codex／
Cursor／AGY 的 binding 都不變；只撤回 Claude binding，並在對應的 receipt entry 標記
`claudePluginProvided`。

| 狀態 | 意義 | Claude project binding |
| --- | --- | --- |
| `ENABLED` | 所有適用的 plugin record 皆已啟用且 catalog 驗證通過 | plugin 提供的 identity 撤回，其餘照常發佈 |
| `DISABLED`、`NOT_APPLICABLE`、`ABSENT`、`INACTIVE` | plugin 已停用、只裝在別的專案、未安裝，或使用 `--claude-plugin-state inactive` | 全部發佈，先前撤回的會還原 |
| `CLI_NOT_INSTALLED` | 沒有 `claude` 指令 | 視同 `ABSENT`；若 receipt 已有撤回紀錄則視同 `UNKNOWN` |
| `UNKNOWN` | CLI 失敗、逾時、輸出格式不良、record 互相矛盾、有載入錯誤，或 catalog 缺少／漂移 | 不刪除也不還原；若本次會新增 Claude binding，以 `CLAUDE_PLUGIN_STATE_UNKNOWN` 停止 |

撤回只移除 receipt 擁有、且仍指向 receipt 記錄位置的 symlink。連結被改指向或被換掉會以
`MANAGED_CONTENT_CHANGED` 停止；該路徑上不屬於 receipt 的項目原樣保留並回報
`UNOWNED_ENTRY_PRESERVED`。還原時若路徑上有外來項目，以 `GENERATED_PATH_COLLISION` 停止。
plugin 的名稱與某個已選取 skill 相同、stable ID 卻不同時，照常發佈並回報
`SAME_NAME_DIFFERENT_IDENTITY`。

執行結果會印出 `Claude plugin dhpk@dhpk: <狀態>; withdrew N, restored M project bindings`。
可用 `--claude-plugin-state inactive`（或 `DHPK_CLAUDE_PLUGIN_STATE=inactive`，旗標優先）
略過檢查，預設為 `auto`；`DHPK_CLAUDE_PROBE_TIMEOUT_MS` 可調整 30 秒的探測上限。`claude` 指令只從 `PATH` 中的絕對路徑
項目解析，且絕不使用專案根目錄內的檔案；找不到合格者時狀態為 `CLI_NOT_INSTALLED`。若 `claude` 只存在於專案根目錄內，狀態為
`UNKNOWN`（原因 `CLAUDE_CLI_INSIDE_PROJECT`；plugin 在該專案確定未啟用時改用
`--claude-plugin-state inactive`）。專案內指向全域 `claude` 的連結同樣會被拒絕；
解法是使用位於專案外的 `PATH` 項目。`claude` 若是版本管理工具的 shim，狀態為 `UNKNOWN`（原因
`CLAUDE_CLI_VERSION_MANAGER_SHIM`）；解法是把真正 `claude` 所在的目錄放在 `PATH` 中 shim 之前。plugin 各根目錄的版本或 identity 不一致時為
`UNKNOWN`（`PLUGIN_ROOTS_DISAGREE`）；只有 catalog 雜湊不同不算不一致，記錄的雜湊取自
Host 實際讀取的根目錄（`readFromFolder`，否則 `installPath`）。Host
回報的 `enabled` 已實測（Claude Code 2.1.326）是以工作目錄計算的有效值，但 Host 並未
文件化這點。

`--rollback` 會精確還原 snapshot；退回到撤回之前的狀態會在 plugin 仍啟用時重建重複連結，
下一次以 Claude 為目標的執行會再撤回一次。

若以 `CLAUDE_PLUGIN_STATE_UNKNOWN` 停止：

1. 讓 `claude plugin list --json` 能在該專案內正常執行。
2. 若該專案確定沒有啟用 `dhpk@dhpk`，改用 `--claude-plugin-state inactive` 重跑。
3. 把 plugin 更新到 0.69.0 以上，catalog 從該版本開始提供。

### 中斷的安裝與明確復原

shared projection 的一次變更是一個 transaction，記錄在
`.agents/.dhpk-installed.transaction.json`。中斷時以下列指令復原：

```bash
node "$DHPK_ROOT/scripts/ci/install-native-shared-skills.js" recover \
  --project-root "$PROJECT_ROOT"
```

0.72 或 0.73 installer 留下的 held transaction 需用 dhpk 0.74.x 的 `--recover`。
中斷的 project sync 見[最後可解除安裝的版本](#last-release-with-uninstall)。

### 復原 receipt-owned shared skills

dhpk 不會改寫你改動或刪除的 receipt-owned 檔案。請先還原受損的內容。若有中斷的
transaction（`.agents/.dhpk-installed.transaction.json`），在那之前先復原（見
[中斷的安裝與明確復原](#中斷的安裝與明確復原)）。project sync 已移除（ADR-0045）；要解除
安裝，見[最後可解除安裝的版本](#last-release-with-uninstall)，再改用 native 途徑
（[Codex](#native-codex)；Cursor 沒有，見[未驗證的本機套件](#native-cursor)）。

若缺少共用帳本 `.agents/.dhpk-installed.json`，請在解除安裝前從備份還原。若沒有備份，
舊版解除安裝會移除 Host receipt 擁有的內容，並留下 `.agents/skills` 內的共用技能。請自行
將 dhpk 的技能目錄移出 `.agents/skills`，保留你自己的技能，以及移出內容的副本。

已啟用的 plugin 提供的 identity 缺少 `.claude/skills/<name>` 連結是預期行為，見
[Claude plugin 與 project binding](#claude-plugin-與-project-binding)。

Host 目錄（`.codex/` 或 `.cursor/`）被刪除時不需要修復：舊版解除安裝可直接執行。

當 `.agents/skills/` 下原本受管理的 skill 目錄被換成 symlink，或 receipt-owned
檔案遺失或被編輯，且你要讓某次解除安裝移除整個安裝時，依此程序處理。只移除 symlink 不會恢復
receipt 完整性。英文版的 [復原程序](platform-installation.md#recover-receipt-owned-shared-skills)
包含列出預期 SHA-256 的唯讀指令。

1. 停止 consumer 專案的所有寫入程序。保留目前的
   `.agents/.dhpk-installed.json`、衝突 symlink、其 target 與可用備份，存放於
   managed／discovery tree 之外，並記錄目前 receipt 的 SHA-256。
   若存在 `.agents/.dhpk-installed.transaction.json`，先停止人工復原，透過
   [中斷的安裝與明確復原](#中斷的安裝與明確復原)處理中斷的 transaction；失敗時保留診斷與
   備份，交由維護者協助。
2. 找到符合**目前 receipt** 所記錄安裝內容的實體 skill 備份，例如替換前保存的
   原始目錄。rollback 目錄是上一版內容，只能作為候選來源；目前 canonical source
   也可能與 generated output 不同。
3. 讀取目前 receipt 的 `managedPaths` 與 `generatedFingerprints`，逐一比較受影響
   skill 下所有備份檔案的 SHA-256，包含 scripts 與 resources。每個檔案必須存在、
   為 regular file、所有父目錄均為實體目錄且沒有 symlink。可用 `sha256sum`，macOS
   用 `shasum -a 256`。這項比對不代表 receipt 真實性已驗證；installer 執行時
   會驗證 sealed receipt。
4. 任一檔案遺失、不安全或 hash 不符時停止，保留 receipt 與 consumer 內容，取得
   符合的備份或維護者協助。
5. 全部備份檔案符合後，將衝突 symlink 本身移到另一個保存位置，勿跟隨 target。
   已移除 symlink 時保持 destination 不存在。若受影響的 skill 是內含已編輯檔案的目錄，
   先將整個目錄移到另一個保存位置。確認 project 下所有父目錄均為實體，
   destination 不存在（包括 dangling link），再將驗證過的 skill 還原至原位置為
   實體目錄與檔案，只還原 receipt 列出的檔案；備份內其他 foreign files 保留在外部。
   重新比對還原檔案的 hash 與 receipt 未變的 hash，保留備份、無關檔案及其他 Host bindings。
6. 解除安裝。project sync 使用[最後可解除安裝的版本](#last-release-with-uninstall)，
   最後執行 native 步驟；`gen-agents-skills.js` 的 projection 使用其 `--uninstall`。若回報其他受影響路徑，對該路徑重複比對；receipt 驗證失敗時
   保留診斷。勿刪除 receipt entries 或用 `--force` 繞過 ownership／fingerprint 驗證。

## Cursor standard Agent Plugin（Retired）

本機套件 `dhpk-agent` 已退役（ADR-0045）。不要再安裝；沒有受支援的 native 途徑，見[未驗證的本機套件](#native-cursor)。
只保留 `dhpk-install agent-plugin status` 與[手動移除](#cursor-local-package-upgrade)。

Cursor desktop GUI、**Customize → Plugins**、desktop
`cursor` binary 與 project-local `.cursor/` 檔案是不同安裝路徑。

## Cursor Plugin（Retired 本機套件）

本機套件 `dhpk-cursor` 已退役（ADR-0045）。不要再安裝；沒有受支援的 native 途徑，見[未驗證的本機套件](#native-cursor)。
只保留 `dhpk-install cursor status` 與[手動移除](#cursor-local-package-upgrade)。
見[最後附有封存檔的版本](#last-release-with-archives)。

<a id="cursor-local-package-upgrade"></a>

### 移除已退役的 Cursor 套件

status 會列出找到的每個退役目錄：`~/.cursor/plugins/local/dhpk-agent`、
`~/.cursor/plugins/local/dhpk-cursor` 與 `~/.agents/plugins/dhpk-agent`。dhpk 不提供刪除它們的
指令。請逐一手動移除；若是符號連結，只移除連結、不動其目標。接著再執行
`dhpk-install status --all`。本版 Cursor 沒有受支援的 native 途徑，見[未驗證的本機套件](#native-cursor)。

不要在 `~/.cursor/plugins/local/` 保留 `dhpk-agent` 或 `dhpk-cursor` 的常駐副本或
連結：這兩個本機套件已退役。

## AGY／Antigravity CLI plugin

<!-- retired-command: explains the refusal of these actions -->
自訂的 receipt-owned installer 已移除（ADR-0045）。請使用 [native 途徑](#native-agy)。
`dhpk-install agy-plugin <plan|verify|install|update>`（含 `update --reset`）以
`RETIRED_ROUTE`（exit 2）結束，不寫入任何內容並印出原生步驟。`update --all` 將自訂安裝
回報為 `RETIRED` 並保留。

status 將 canonical 或 legacy path 上的自訂安裝回報為 `RETIRED_ROUTE`。原生套件為
`CURRENT`，版本較舊時為 `DRIFT` 與 `VERSION_DRIFT`。自訂安裝請在 native 安裝前備份目錄並
移走；或見[最後可解除安裝的版本](#last-release-with-uninstall)。

`manifests/distribution-inventory.json` 中的 package tier 為 `supported`；此標題的「Experimental」指 runtime evidence，仍與 package 及 discovery evidence 分開。

AGY 透過它的 [native 途徑](#native-agy)安裝已提交的套件 `dist/plugin/`。
repository build 寫入該套件的 AGY 檔案，不改 canonical `agents/`。沒有任何版本再建置
獨立的 AGY 封存檔。見[最後附有封存檔的版本](#last-release-with-archives)。

### AGY install-path contract

path contract 版本固定在 `manifests/distribution-inventory.json`，並記錄每條路徑的實測 AGY 版本。
AGY 1.5.32 實測的 canonical path 是 `$HOME/.gemini/config/plugins/dhpk/`；較早的
`$HOME/.gemini/antigravity-cli/plugins/dhpk/`（AGY 1.4.12 實測）仍保留為 legacy candidate，供唯讀偵測。
任一路徑上的自訂安裝回報 `RETIRED_ROUTE`。

證據（agy 1.5.32）：`agy plugin list` 列出安裝於
`~/.gemini/config/plugins/dhpk/` 的 receipt-owned 套件，新 session 會從該目錄載入 dhpk skills。
同一批檔案放在 `~/.gemini/antigravity-cli/plugins/dhpk/` 則不會被載入。

證據（agy 1.4.12，2026-11-01 探測）：`agy agents` 列出當時以 receipt-owned 方式安裝於
`~/.gemini/antigravity-cli/plugins/dhpk/` 的全部 agent（該安裝早於 `qa-executor` 與 `docs-writer`），而 `agy plugin list`
回傳 `[]`。這個空清單描述的是 AGY 1.4.12 的 agent discovery，不是 AGY 1.5.32 的 skill 載入。宣告 `model: flash_lite` 的 agent
在 runtime 成功執行，儘管 vendor subagent 頁面只列出 `inherit`、`flash`、`pro`。
宣告 MCP tool 但其 server 未在 agy 註冊的 agent 會無法啟動，因此產生的 package
會移除所有 server 未在 package 內宣告的 MCP tool。

`status` 是唯讀操作。receipt-owned legacy installation 會回報 `LEGACY_OWNED`；
canonical 與 legacy 同時存在時回報 `BLOCKED`／`AMBIGUOUS_TARGETS`，請逐一處理各 root。

若 target 有 foreign file 或 changed owned file，視為 collision 並保持原檔。若 physical
Git checkout 沒有相符的 AGY receipt，分類為 `FOREIGN_CHECKOUT` 並回傳 `BLOCKED`。
`status` 不會 migration、adoption、覆寫或移除 foreign target。

CI 以真正的 `agy` client 驗證已提交的套件。該檢查不證明 native runtime，runtime 維持 `NOT_RUN`。`agy-project` platform probe 適用於具有合法 shared projection 與 receipt 的 consumer project root。

原生 discovery、模型及 Subagent runtime 只在改動對應整合或明確請求時執行；未執行維持 `NOT_RUN`，缺少能力維持 non-pass。安裝 receipt、static manifest 或 discovery listing 不能當作 runtime `PASS`。歷史 AGY 1.1.13 的 loader 限制與研究結果維持原證據狀態。

## Maintainer evidence

每個 generated surface 記錄 release version、source commit/tag、inventory
digest、generator version、stable IDs、public names、transforms 與 physical
fingerprints。release evidence 另記 client versions、install route、probe
result 及所有未執行 gate。版本控管的規範見
`openspec/specs/`（特別是 `agy-cli-subagent-plugin/spec.md` 與
`platform-installation-documentation/spec.md`）與
[distribution surface guide](./distribution-surfaces.zh-TW.md)。

<a id="cross-version-release-rehearsal"></a>

### 跨版本 Release Rehearsal（`v(N-1)` -> `HEAD`）

每次發布候選皆透過 `scripts/release/release-rehearsal.js`（以及在
`scripts/release/release-verify.sh --mode dry-run --rehearse-upgrade` 中執行）
演練跨版本升級與回滾（`schema: dhpk.release-rehearsal.v1`）：

```bash
node scripts/release/release-rehearsal.js \
  --repo-root /path/to/dhpk \
  --offline \
  --json
```

Rehearsal 會從完整 Git 歷史自動解析先前的 release tag `v(N-1)`（或使用明確傳入的
`--prior-tag <vX.Y.Z>`），在隔離沙箱中驗證 `v(N-1)` -> `HEAD` 升級、冪等重跑、
rollback、`generated/` -> `dist/` marketplace 遷移，以及雙層
Duplicate Discovery。`--offline` 會誠實保留
即時探測為 `NOT_RUN`／`UNAVAILABLE` 而非偽造 `PASS`；僅在明確授權即時 CLI 驗證時使用
`--execute-live`。支援 `--out-file <path>` 以 `0600` 權限寫出結果。
