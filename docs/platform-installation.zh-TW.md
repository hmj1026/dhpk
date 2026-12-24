# 平台安裝指南

> **Languages**: [English](./platform-installation.md) · **繁體中文**

## 範圍與 runtime 證據（#848/#854）

安裝驗收涵蓋選定的格式、資源、設定、所有權與生命週期檢查。只有選定的整合
變更、啟用缺陷或明確 native 要求，才需要 native runtime 證據。Named-role
canary 與 registry diagnostics 仍可供這些情境使用；必要檢查不可用或失敗時仍
不是通過。Skills-only 安裝不代表所有 Host 都已有 runtime proof。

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
| Claude Code 技術棧模組 | `/plugin install dhpk-stacks@dhpk`（需要 `dhpk`） | 同上；`modules` 在此 plugin 的設定 | Fresh-session `/dhpk:harness-setup --show` | 只含技術棧 skill 與模組；`modules` 選取前沒有任何模組啟用 |
| Claude Code Directory Plugin（`dhpk-lite`，純指引） | 未上架官方 Claude Plugin Directory（`NOT_PUBLISHED`）；請改裝 Full Plugin：`/plugin marketplace add hmj1026/dhpk`，再執行 `/plugin install dhpk@dhpk`（套件來源：`dist/claude-directory/package`）；與 Full Plugin `dhpk` 互斥 | 安裝 `dhpk@dhpk` 前先透過 `/plugin uninstall dhpk-lite` 停用／移除 `dhpk-lite` | Fresh-session `/dhpk-lite:flow-drive` | 純指引（`/dhpk-lite:<skill>`）；隨附套件內的每個 catalog skill（其中 6 個透過 `mode: manual` 的 Manual Procedure 執行）及其 agents；不含 hooks、scripts、`userConfig`、`agents/INDEX.md` 與外部 CLI agents |
| Codex Public Plugin（native） | 於 checkout：`codex plugin marketplace add <checkout>`、`codex plugin add dhpk@dhpk`，再於 session 執行 `$dhpk-setup` 取得 subagents | [更新與移除](#native-codex) | `node scripts/maintainer/native-route-probe.js --host codex` | 紀錄為 `PASS` 時，為 Codex **支援的原生途徑**；不可與 `codex-sync` 併用 |
| Cursor native plugin（Portable Core） | 於 checkout 或 release 原始碼：`cp -R dist/plugin ~/.cursor/plugins/local/dhpk`（目標目錄必須不存在） | [更新與移除](#native-cursor) | `node scripts/maintainer/native-route-probe.js --host cursor` | 紀錄為 `PASS` 時，為 Cursor **支援的原生途徑** |
| AGY `agy plugin install`（Portable Core） | 於 checkout 或 release 原始碼：`agy plugin install dist/plugin` | [更新與移除](#native-agy) | `node scripts/maintainer/native-route-probe.js --host agy` | 紀錄為 `PASS` 時，為 AGY **支援的原生途徑**；不可與下方 receipt-owned AGY 套件併用 |
| Codex project-local sync | checkout：`bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh` 或 `dhpk-install codex-sync install --project-root <dir>`（資料來源：`DHPK_INSTALLER_ROOT`，絕不用 `CLAUDE_PLUGIN_ROOT`）。sync 需使用 repository checkout；已安裝的 Claude plugin 不含 `codex/` | `--update`、`--migrate`、`--uninstall`（或 `dhpk-install codex-sync update\|uninstall --project-root <dir>`）；`--force` 只繞過 project-root heuristic | `.codex/.dhpk-installed.json` schema-v3、`.agents/skills/` 直接探索、`$dhpk-<name>` / `$change-verdict` discovery、`dhpk-install codex-sync status` | ADR-0045 將退役的舊途徑；仍支援；安裝不等於 runtime callable |
| OpenAI Public Plugin Directory（Codex 與 ChatGPT Work） | 公開 listing 出現後，在產品 Plugins Directory 搜尋 DHPK | 使用該產品的 plugin manager | 核准的公開 listing，以及每個 Host 的 fresh-session workflow probe | 目前僅為 candidate，狀態 `NOT_PUBLISHED`；local/repository marketplace 僅供開發 |
| Standard Agent Plugin | 從 GitHub Release 下載 `dhpk-agent-<version>.tar.gz`，或執行 `bin/dhpk distribution build agent-plugin`；再透過已驗證 client route 安裝 `dist/on-demand/dhpk-agent/` | 由 client 更新或移除。Cursor 的本機 symlink 若指向 checkout 的套件，先執行 `bin/dhpk distribution build agent-plugin --json`，再由 client 重新載入套件 | root `plugin.json`、schema、固定 `skills/`、optional `mcp.json`、provenance、`dhpk-install agent-plugin status` | 結構合規不等於 Codex runtime proof |
| Cursor standard Agent Plugin | Cursor Customize/Plugins，或 local `~/.cursor/plugins/local/dhpk-agent` | Cursor reload/update/remove，或替換該 local package | root `plugin.json`、portable skills/MCP discovery、client version | 僅 portable skills/MCP；不宣稱 Cursor-native parity |
| Cursor Plugin | 從 GitHub Release 下載 `dhpk-cursor-<version>.tar.gz`，或執行 `bin/dhpk distribution build cursor-plugin`；複製到 `~/.cursor/plugins/local/dhpk-cursor`，並另安裝 `dhpk-agent` 供 shared portable skills 使用 | Cursor refresh/update/remove；只 rollback Cursor-owned files；shared Agent package 另行更新 | `.cursor-plugin/plugin.json`、rules、agents、commands、hooks、variables、shared-skill IDs | native components 需 Cursor evidence；shared portable skills 由 `dhpk-agent` 單獨擁有；缺口為 `SKIP_INCOMPATIBLE` |
| Cursor project-local sync | checkout：`bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh` 或 `dhpk-install cursor install --project-root <dir>`（資料來源：`DHPK_INSTALLER_ROOT`，絕不用 `CLAUDE_PLUGIN_ROOT`）。sync 需使用 repository checkout；已安裝的 Claude plugin 不含 `cursor/` | `--update`、`--migrate`、`--uninstall`（或 `dhpk-install cursor update\|uninstall --project-root <dir>`）；`--force` 只繞過 project-root heuristic | `.cursor/.dhpk-installed.json` schema-v3、`.mdc` rules、managed entries、`dhpk-install cursor status` | ADR-0045 將退役的舊途徑；仍支援；native hooks 不在 v1；安裝不等於 runtime callable |
| Cursor CLI launch-scoped probe | 登入後執行 `cursor-agent --plugin-dir <agent-package> --plugin-dir <cursor-package>` | CLI 沒有 persistent install；更新 source package 或 local symlink 後重開 session | `cursor-agent --version`、`cursor-agent status` 與 read-only `--mode ask` probe | Experimental/conditional：CLI help 有此 flag，但官方 CLI 文件尚未建立 plugin component discovery；release probe 使用隔離的 shared-network bubblewrap namespace，不得 unrestricted 執行 |
| AGY native plugin | 從 GitHub Release 下載 `dhpk-agy-<version>.tar.gz`，或執行 `bin/dhpk distribution build agy-plugin`，再由 receipt-owned installer 安裝至 inventory-owned canonical path `~/.gemini/config/plugins/dhpk/` | canonical path 使用 `install-agy-plugin.js update`；legacy receipt-owned 安裝則以 `migrate` 取代 `update`。亦可 `uninstall` 或 `rollback`。省略 `--source` 時，installer 會退回 `dist/on-demand/dhpk-agy`；若該目錄不存在，先以 `bin/dhpk distribution build agy-plugin` 建置。過期的本機建置可能裝到較舊版本。foreign files 保留，collision fail closed | AGY package validator；`agy plugins list` 只列 import；隔離 HOME 的 `agy agents` 才是 native load；`dhpk-install agy-plugin status`；以及 optional bounded Subagent probe | ADR-0045 將退役的舊途徑。Package tier 為 `supported`；runtime evidence 為 Experimental，因 package/discovery 與 runtime 分開；缺少 `agy` 為 `UNAVAILABLE` |

<a id="cross-host-installation-matrix"></a>

## Cross-Host installation and verification matrix

此矩陣作為所有 Host 入口、明確 installer 資料來源選擇、遷移與復原邊界，以及驗證指令的單一可連結索引（與英文 SSOT 同步）。

| Host／surface | Canonical entrypoint(s) | 資料來源選擇器（ADR-0038） | 遷移與所有權備註 | 驗證指令 |
|---|---|---|---|---|
| Claude Code（`claude`） | `/plugin install dhpk@dhpk`、`/plugin install dhpk-stacks@dhpk`、`bash scripts/install.sh`、`scripts/setup/install-assets.sh`（或 Skill 內 `skills/harness-setup/scripts/install-assets.sh`） | 所屬 plugin/package root（`dhpk_plugin_root` / `package-root.js`）；`install-assets.sh` 使用 `--source <dir>` / `--source-artifact <dir>` | 勿同時啟用 `dhpk@dhpk` 與 `dhpk-lite`；專案 asset 使用獨立 Asset Receipt `.claude/dhpk/.dhpk-asset-receipt.json`（`dhpk.asset-receipt.v1`） | `dhpk-install claude status --project-root <dir> --strict --json`、`node scripts/ci/check-duplicate-discovery.js --host claude --project-root <dir>`、`claude plugin validate /path/to/dhpk --strict` |
| Claude Code Directory（`dhpk-lite`） | 官方 Claude Plugin Directory 為 `NOT_PUBLISHED`；請改裝 Full Plugin（`/plugin marketplace add hmj1026/dhpk`，再執行 `/plugin install dhpk@dhpk`）（套件來源：`dist/claude-directory/package`） | 自包含精簡套件（script-backed skill 使用 `mode: manual`） | 安裝 `dhpk@dhpk` 前先移除 `dhpk-lite` | `npm run validate:directory-plugin`、fresh-session `/dhpk-lite:flow-drive` |
| Codex Public Plugin（`codex-native`） | `codex plugin marketplace add <checkout>` + `codex plugin add dhpk@dhpk` + `$dhpk-setup` | 已提交的 Portable Core `dist/plugin/` | Codex **支援的原生途徑**（[步驟](#native-codex)）；與 `codex-sync` 互斥 | `node scripts/maintainer/native-route-probe.js --host codex`、`dhpk-install codex-native status --strict` |
| Cursor native plugin | `cp -R dist/plugin ~/.cursor/plugins/local/dhpk` | 已提交的 Portable Core `dist/plugin/` | Cursor **支援的原生途徑**（[步驟](#native-cursor)） | `node scripts/maintainer/native-route-probe.js --host cursor` |
| AGY `agy plugin install` | `agy plugin install dist/plugin` | 已提交的 Portable Core `dist/plugin/` | AGY **支援的原生途徑**（[步驟](#native-agy)） | `node scripts/maintainer/native-route-probe.js --host agy` |
| Codex project-local sync（`codex-sync`） | `bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh` 或 `dhpk-install codex-sync <plan\|install\|update\|uninstall> --project-root <dir>` | `DHPK_INSTALLER_ROOT`（絕不用 `CLAUDE_PLUGIN_ROOT`）；可執行碼永遠從 installer 自身套件載入 | 直接由 `.agents/skills/` 探索（[ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md)）；`--update` 退役未變更的 `.codex/skills/<name>` link；若 native `dhpk@dhpk` 已啟用則阻擋 | `dhpk-install codex-sync status --project-root <dir> --strict`、`bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --update --plan --json`、`node scripts/ci/check-duplicate-discovery.js --host codex --project-root <dir>` |
| Cursor project-local sync（`cursor`） | `bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh` 或 `dhpk-install cursor <plan\|install\|update\|uninstall> --project-root <dir>` | `DHPK_INSTALLER_ROOT`（絕不用 `CLAUDE_PLUGIN_ROOT`）；可執行碼永遠從 installer 自身套件載入 | Schema-v3 `.cursor/.dhpk-installed.json` + shared `.agents/.dhpk-installed.json`；保留 Consumer Evidence gate（[ADR-0023](adr/0023-native-installers-delegate-skills-to-the-shared-projection.md)） | `dhpk-install cursor status --project-root <dir> --strict`、`bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh --update --plan --json`、`node scripts/ci/validate-cursor-sync.js` |
| Cursor／Standard Agent Plugin（`agent-plugin`、`cursor-plugin`） | `bin/dhpk distribution build agent-plugin` / `cursor-plugin` -> `~/.cursor/plugins/local/dhpk-{agent,cursor}` | 隨選建置封存檔或 `dist/on-demand/dhpk-{agent,cursor}` | Portable skills 由 `dhpk-agent` 擁有；Cursor UI marketplace hash cache（`~/.cursor/plugins/cache/dhpk/`）非 SSOT（`CACHE_DRIFT`） | `bin/dhpk distribution agent-plugin validate --json`、`bin/dhpk distribution cursor-plugin validate --json`、`dhpk-install agent-plugin status --strict` |
| AGY native plugin（`agy-plugin`） | `bin/dhpk distribution build agy-plugin` + `node scripts/ci/install-agy-plugin.js install --source dist/on-demand/dhpk-agy --json` | `--source <package>`（建置產物或 staging 目錄）；canonical target 為 `~/.gemini/config/plugins/dhpk/`（AGY 1.5.32 實測） | 舊版 `$HOME/.gemini/antigravity-cli/plugins/dhpk/`（AGY 1.4.12 實測）需明確執行 `install-agy-plugin.js migrate`；`FOREIGN_CHECKOUT` 與 `AMBIGUOUS_TARGETS` fail closed | `bin/dhpk distribution agy-plugin validate --json`、`node scripts/ci/install-agy-plugin.js status --json`、`dhpk-install agy-plugin status --strict` |
| 跨 Host 診斷與復原 | `dhpk-install status --all`、`dhpk-install --recover`、`node scripts/ci/check-duplicate-discovery.js`、`node scripts/release/release-rehearsal.js` | 所屬 checkout／套件根目錄（`scripts/lib/package-root.js`）；Install History 使用 `DHPK_INSTALL_HISTORY_FILE` / `XDG_STATE_HOME` | 不可傳入裸 `codex` 給 `dhpk-install`（exit 64）；請改用 `codex-sync` 或 `codex-native` | `dhpk-install status --all --project-root <dir> --strict --json`、`node scripts/ci/check-duplicate-discovery.js --project-root <dir>` |

<a id="dhpk-installer-root-contract"></a>

### 資料來源選擇契約（`DHPK_INSTALLER_ROOT`，ADR-0038）

依 [ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md)，可執行程式碼與 installer payload 資料有嚴格邊界：

- **可執行程式碼根目錄**：Bash 腳本（`dhpk_plugin_root` / `$HERE`）與 Node.js 模組（`scripts/lib/package-root.js` `resolveOwningPackageRoot`）永遠從自身所屬的實體套件解析可執行碼，**絕不**讀取或注入 `CLAUDE_PLUGIN_ROOT` 來選取執行期腳本或 installer 邏輯。
- **明確 installer 資料來源選擇器（`DHPK_INSTALLER_ROOT`）**：`scripts/hooks/install-codex-skills.sh`、`scripts/hooks/install-cursor-harness.sh` 與 `scripts/lib/install-adapters/codex-cli.js` 接受 `DHPK_INSTALLER_ROOT` 作為唯一明確的 payload 資料來源覆寫（`codex/`、`cursor/`、`manifests/`、`skills/`）。`CLAUDE_PLUGIN_ROOT` **絕不**用於選取 Codex 或 Cursor installer 的資料來源。
- **無效來源 fail-closed 停止**：若 `DHPK_INSTALLER_ROOT` 指向不存在、只透過 `CDPATH` 找到，或不完整的目錄（例如缺少 `codex/` 或 `cursor/`），安裝會立即停止，不進行 fallback 搜尋也不寫入目標。
- **Checkout validator 變數（`DHPK_ROOT`）**：在 consumer 專案外執行 repository validator 或測試（`scripts/ci/...`、`tests/...`）時，維護者命令慣例會設 `DHPK_ROOT=/absolute/path/to/dhpk`；Codex/Cursor installer 本身讀取的是 `DHPK_INSTALLER_ROOT`，不是 `DHPK_ROOT`。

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
| Codex project-local sync | Codex project-local loader；schema-v3 receipt；最低 Codex CLI 0.159.0（role 使用 `gpt-6.1-terra`，需 0.159.0+；2026-11-01 於 0.166.0 探測） | Linux、macOS 或 WSL POSIX shell，從 project root 執行 | `bash`、`git`、Node.js（Codex installer 以 Node.js 執行） | 執行 installer、檢查 `.codex/.dhpk-installed.json`，並執行列出的 metadata/test 命令 |
| Codex Public Plugin（native） | 支援 marketplace/plugin 命令的 Codex CLI；執行 `codex --version`；最低 Codex CLI 0.159.0（role 使用 `gpt-6.1-terra`，需 0.159.0+；2026-11-01 於 0.166.0 探測） | Linux、macOS 或 WSL shell；同一專案沒有 `codex-sync` 安裝 | `codex`、marketplace access、`git` | 執行 marketplace route 並記錄 CLI 輸出；CLI/route 缺少時為 `UNAVAILABLE` 或 `BLOCKED` |
| OpenAI Public Plugin Directory | Codex 或 ChatGPT Work 的 public plugin manager；最低 client version 尚未建立 | 產品支援的 client 或 web surface | 已發布的 DHPK listing 與 account access | 公開 listing 核准並可見前維持 `NOT_PUBLISHED`；分別記錄 client version 與 fresh-session discovery |
| Standard Agent Plugin | 實作 Agent Plugins 1.0.0 schema 的 consumer；最低 client version 尚未建立 | client 支援的 OS；package validation 從 POSIX shell 執行 | 已驗證的 Agent Plugin loader；Node.js 僅供結構驗證 | 執行兩個 package 命令，再記錄 client discovery evidence |
| Cursor standard Agent Plugin | 接受 portable package 的 Cursor desktop/plugin loader；記錄 Cursor version；最低版本尚未建立 | Cursor 支援的 desktop OS；local path 為 `~/.cursor/plugins/local/` | Cursor Customize → Plugins 或 local loader；Node.js 僅供 validation | reload 後觀察 discovered skills/MCP；無 loader 為 `UNAVAILABLE` 或 `BLOCKED` |
| Cursor Plugin（native） | 支援 `.cursor-plugin/plugin.json` 的 Cursor plugin loader；記錄 Cursor version；shared portable skills 另安裝 standard `dhpk-agent` package；最低版本尚未建立 | Cursor 支援的 desktop OS；local path 為 `~/.cursor/plugins/local/` | Cursor reload/UI、local filesystem、無 secret 的 variable 設定；以 Agent provenance 比對 shared IDs | reload 後觀察每個 selected native component 與 hook 行為；只有明確 matrix overlay 才能有 Cursor `skills/` |
| Cursor project-local sync | Cursor project-local loader；schema-v3 receipt；最低 Cursor version 尚未建立 | Linux、macOS 或 WSL POSIX shell，從 project root 執行 | `bash`、`git`、Node.js（Cursor installer 以 Node.js 執行） | 執行 installer、檢查 `.cursor/.dhpk-installed.json`，並執行列出的 installer 測試；缺少 live Cursor client 不得視為 runtime `PASS` |
| Cursor CLI launch-scoped probe | `cursor-agent` 在 `PATH`；記錄 `cursor-agent --version`；使用 `cursor-agent login` 驗證；最低版本尚未建立 | Linux、macOS 或 WSL POSIX shell | `cursor-agent`、`--plugin-dir`、已登入 Cursor session，以及 Linux 上已驗證的 bubblewrap；Node.js 僅供 package validation | Experimental/conditional：先執行 `cursor-agent status` 再做 read-only probe；未登入為 `BLOCKED`、缺 CLI／sandbox 為 `UNAVAILABLE`／`BLOCKED`，discovery 另行記錄；只提供 API key 不接受 |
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
| Codex project-local sync | `install-codex-skills.sh` 或 `--update` 後，選取唯一的 `DHPK Change Verdict` discovery 列，並核對 stable name 為 `change-verdict` | `$change-verdict --mode=code` |
| Codex Public Plugin | 公開 listing 核准後，在 fresh session 的 plugin 選單選取 `DHPK Change Verdict` 列；目前仍是 `NOT_PUBLISHED` | `$change-verdict --mode=code` |
| Cursor project-local sync | `install-cursor-harness.sh` 或 `--update` 後，在 Cursor skill chooser 選取 discovery 的 `change-verdict`；不可改名 `.cursor/skills/change-verdict/` | 使用 Cursor 文件定義的 skill UI／entrypoint 呼叫已選取的 `change-verdict` |

Discovery 與實際呼叫要分開記錄。套件、receipt 或選取列只算 discovery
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

從 checkout 安裝時，先預覽再執行安裝腳本：

```bash
bash scripts/install.sh --dry-run
bash scripts/install.sh
```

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

## Codex、Cursor、AGY 的 native 安裝途徑

請優先使用這些途徑（[ADR-0045](adr/0045-one-portable-core-with-per-host-extensions.md)）。
三者都安裝 checkout 或 release 原始碼封存檔中已提交的 `dist/plugin/`，指令在該根目錄執行。
project sync 與 receipt-owned 的 AGY 套件是 ADR-0045 將退役的舊途徑；不要與
native 途徑併用，否則同一名稱會列出兩次。

只有當 `manifests/native-route-evidence.json` 中的紀錄為 `PASS` 時，該途徑才算支援。
`node scripts/maintainer/native-route-probe.js --host <codex|cursor|agy> --write`
會以已登入的 client 在 disposable home 中重做檢查，並記錄 client 版本、套件版本、
各項 check 與結果。它不在 CI 執行。`UNAVAILABLE` 或 `NOT_RUN` 不會覆蓋先前的 `PASS`。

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

更新：先更新 checkout 或執行 `codex plugin marketplace upgrade dhpk`，執行下列指令後再執行一次 `$dhpk-setup`：

```bash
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

### Cursor native plugin

這是 Cursor 的支援的原生途徑。目標目錄必須不存在：

```bash
mkdir -p ~/.cursor/plugins/local
cp -R dist/plugin ~/.cursor/plugins/local/dhpk
```

重新載入 Cursor，或開新的 `cursor-agent` session。更新或移除：

```bash
rm -rf ~/.cursor/plugins/local/dhpk
cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # 僅更新時
```

未依原文執行：安裝、更新與移除指令。probe 以 Node.js（而非 `cp -R`）將同一目錄複製到相同位置。`cursor-agent plugin marketplace add` 會改動你的帳號，未經驗證，
不屬於本途徑。其他產品的 `cursor-agent` 執行檔視為 `UNAVAILABLE`；請以
`--cli <path>` 指定 probe 使用的執行檔。

<a id="native-agy"></a>

### AGY native install

這是 AGY 的支援的原生途徑：

```bash
agy plugin install dist/plugin
```

更新：

```bash
agy plugin uninstall dhpk
agy plugin install dist/plugin
```

以 `agy plugin uninstall dhpk` 移除。probe 以 `dist/plugin` 的絕對路徑執行安裝指令。
probe 未執行：更新與移除指令。AGY 不會把 explicit-only skill 列給模型。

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
（`DHPK_CURSOR_HOST_HOME` 或 `DHPK_AGY_HOST_HOME`）。執行前透過 provider
login flow refresh session；不要複製 developer HOME，也不要把 credentials
放進 command arguments、logs 或 receipts。Cursor 與 AGY probe 維持
read-only package、disposable HOME，並要求受控 bubblewrap namespace。AGY
runtime 先使用 `--unshare-all` 再使用 `--share-net`；DNS/proxy 失敗分類為
`DNS_UNAVAILABLE` 或 `TRANSPORT_UNAVAILABLE`，有界 timeout output 維持
non-PASS。

受監督的順序是：先 preflight exact tree，再 deploy 同一棵 tree，執行七個
identity rows，驗證六個 required-runtime rows，並保留 receipt。失敗時保留
receipt，只移除 receipt-owned temporary files，透過 provider refresh/revoke
session，再 rollback deployment 後重試。不可重用 dirty checkout，也不可把
preflight `PASS` 升級成 `COMPLETE`。

<a id="unified-lifecycle-cli"></a>

## Unified lifecycle CLI

`dhpk-install <surface> <action>` 是共同 lifecycle entrypoint（並提供跨 surface 的
`dhpk-install status --all`、`dhpk-install verify` 與 `dhpk-install --recover`）。
`<surface> verify` 是單一 surface 的 plan 與 distribution check；`dhpk-install verify`
則是跨 surface 的唯讀 consumer structural acceptance check（輸出 `dhpk.consumer-verify.v1`，
並支援 opt-in 的 `--expect-project-surfaces <list>`）。`--strict` 為與 `status` 保持參數一致而接受；無論是否加上 `--strict`，`verify` 只要發現問題就會失敗。

`dhpk-install verify --upgrade-plan --project-root <dir>` 會依據 status 預覽升級步驟，
並標示必須在 Host 執行的操作。加上 `--json` 可讀取 `upgradePlan` 欄位。
請依序執行 Codex sync 與 Cursor 的更新。共用的專案安裝鎖以
`DHPK_INSTALL_LOCK_WAIT_SECONDS` 限制等待時間。
驗證失敗時，計畫不會顯示 `READY`。違反政策時，計畫會略過該 surface 的升級步驟。
缺少指定的專案安裝也適用。只有豁免的漂移時，計畫仍顯示 `CHANGES_PENDING`，退出碼為 0。

`dhpk-install update --all [--project-root <dir>] [--dry-run] [--yes] [--json]`
未加 `--yes` 時只會預覽，效果與 `--dry-run` 相同。加上 `--yes` 後會依固定順序更新
已安裝的 surface，接著執行 `dhpk-install status --all --strict`。
`npm run setup:update` 會帶入 `--yes`。已是最新的 surface 維持 `CURRENT`，不會被改寫。
Claude 會更新套用於此專案根目錄的每一個過期 `dhpk` 與 `dhpk-stacks` 安裝（user、project、local scope），
再逐一檢查安裝版本。`--dry-run` 不做任何變更。對 project-sync surface（`codex-sync` 與 `cursor`），
`install`、`update` 與 `uninstall` 加上 `--dry-run` 時會僅複製專案同步目錄
（`.codex`、`.cursor`、`.agents` 與 `.claude/skills`）至私有暫存目錄、在該副本上執行
實際安裝程式、將路徑映射回原專案並移除副本。`update --all --dry-run` 的表格會顯示
`newVersion` 與 `plannedAction`（JSON 內為 `action`），說明更新、host-owned 步驟或阻擋原因。
沒有變更的 surface 顯示 `CURRENT`。有待套用的變更不會讓 dry run 失敗；需要 `--migrate` 的更新
與實際執行相同，顯示 `BLOCKED` 與 `STALE_RECEIPT`，實際執行會失敗的狀態（含不完整的共用投影）
也會回報相同的 `BLOCKED` 代碼。
非 dry-run 保留 `surface`、`oldVersion`、`newVersion`、`result` 欄位。未安裝的 surface
會略過；缺少 host CLI 則標記為 `UNAVAILABLE` 並繼續其餘項目。此指令絕不強行接管外來目標，
也不會傳入 `--force`。

`dhpk-install <surface> update --reset [--dry-run] [--yes] [--json]` 與
`dhpk-install update --all --reset [--dry-run] [--yes] [--json]` 在未加 `--yes` 或加上
`--dry-run` 時只預覽操作並列出過期快取路徑。加上 `--yes` 後，`claude` 與 `agy-plugin`
會先原地更新，再清理過期快取，全程不解除安裝。更新失敗時保留快取，已安裝且無需變更時
回報 `CURRENT`。任何 surface 若未安裝也沒有快取，均回報 `ABSENT`。若只剩 Claude plugin
快取，則只清理快取。`codex-sync` 與 `cursor` 會依序解除安裝、
清理快取並重新安裝。清理時僅會刪除路徑與 manifest 確認為 dhpk
且版本非目標版本的 cache 目錄；其他 plugin、未知目錄、symlink 或解析出 host cache root
之外的路徑一律保留或拒絕。Claude plugin cache 由所有專案共用；其他安裝仍在使用的版本
會保留並列在 `kept`。若 Claude plugin registry 無效，或更新後 Claude 仍載入舊版，則不移除任何 Claude cache。
若 `codex-sync` 或 `cursor` 解除安裝後重新安裝失敗，指令會回報 `BLOCKED`、保留已移除的快取清單，並列出可重試的 `install` 指令。
`codex-sync` 與 `cursor` 重新安裝時會保留已記錄的安裝模式與
加裝的 skill，指定 `--mode` 時只改用該模式；預覽（`--dry-run` 或未加 `--yes`）會在同一份
專案同步目錄的暫存副本上依序執行解除安裝與重新安裝，只要任一步在實際執行會失敗，預覽就會回報 `BLOCKED`。`codex-sync` 或 `cursor` 的 `install`、`update`（含 dry run）若保留未受管項目未覆寫（`skipped_collision` > 0），會回報 `BLOCKED` 與 `UNOWNED_COLLISION`、以狀態碼 `2` 結束，並以 `dhpk-install <surface> plan --project-root <dir>` 作為下一步；該次執行已寫入的其他檔案會保留。reset 的列回報相同的代碼與下一步（因其他項目已重裝完成，不附帶還原指令）。

`--purge` 為 Cursor marketplace cache（`~/.cursor/plugins/cache/dhpk/`）的 opt-in 旗標：
`dhpk-install <surface|--all> update --reset --purge --yes` 會一併清除該 cache 下非目標
版本的 dhpk-owned 目錄。必須同時搭配 `--reset` 與 `--yes`；針對 Cursor 請加上必填的
`--project-root <dir>`：
`dhpk-install cursor update --reset --purge --yes --project-root <dir>`。

`dhpk-install verify --consumer-probe --project-root <dir> --json` 會使用呼叫端的
`PATH`、`HOME` 與登入狀態，對每個已設定的 Host 執行一次有時間上限的
[模型 canary](platform-installation.md#consumer-probe-canaries)。此旗標可和 `--upgrade-plan`
併用。`--offline` 適用於結構檢查。
Host CLI 會在專案根目錄執行並套用該儲存庫的 hooks 與 MCP 設定，請只在信任的 checkout 使用此旗標。

退出碼為 0 且 stdout 包含 `Available Codex skills (read-only usage catalog):` 時回報 `PASS`；退出碼為 0 且 stdout 以完整 token 列出 usage catalog 的每個公開 skill 名稱時也回報 `PASS`，用以接受 reply-language 指示翻譯過標題的 catalog。缺少可執行檔時回報 `BLOCKED`。
每個 Host 的 canary 上限為 120 秒。逾時、退出碼非 0 或缺少標記時回報 `FAIL`。`FAIL` 或 `BLOCKED` 會將 verify 退出碼提高至至少 1。
未設定的 surface 或結構檢查被阻擋時回報 `NOT_RUN`。報告包含 `consumerProbe` 摘要及
`consumerProbeSurfaces` 中各 surface 的結果，指令和有長度上限的 stdout 尾端均會遮蔽敏感資訊。

允許的 canonical surface 為 `claude`、`codex-sync`、`codex-native`、`agent-plugin`、
`cursor` 與 `agy-plugin`。
`agent-plugin` 和 `agy-plugin` 的 wrapper 支援 `plan`、`verify` 與 `status`，
更新方式列在 surface matrix。
傳入有歧義的裸名稱 `codex` 會以 exit `64`（`INVALID_ARGUMENT`）拒絕，並指示改用
`codex-sync`、`codex-native` 或 `dhpk-install status --all`。例如：

```bash
dhpk-install cursor plan --scope project --json
dhpk-install status --all --project-root /path/to/project --strict --json
```

<a id="dhpk-install-on-path"></a>

### Marketplace 安裝後的 `dhpk-install` 與 `PATH`

`/plugin install dhpk@dhpk` 不會把 `dhpk-install` 放進 `PATH`：Claude Code plugin
cache 內的 plugin 副本沒有 `bin/` 目錄，也沒有 Codex 或 Cursor installer payload。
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
CONSUMER_BLOCKED` 不是 projection `PASS`，也不能提升 support tier。project scope 的
`codex-sync` 與 `cursor` write action（install、update、uninstall）會執行與
`install-codex-skills.sh`、`install-cursor-harness.sh` 相同的 JS installer，且必須明確
指定 `--project-root`；這兩個 surface 收到其他 scope 時會以 exit status 64 拒絕。其他 write action 在任何 mutation 前都會回傳 `BLOCKED`
與 stable `NOT_IMPLEMENTED` diagnostic。兩支 installer script 仍是受支援的
route。Generic route 會持續 fail-closed，直到未來變更明確
移交 ArtifactStore write ownership；只有 adapter characterization 絕不會啟用 mutation。

對有收據的舊版 Codex Sync 或 Cursor projection，可執行
`dhpk-install <surface> update --project-root <dir> --migrate --dry-run` 預覽遷移。
確認後，移除 `--dry-run` 再執行即可套用遷移。

對 project scope 的 `codex-sync` 與 `cursor` `plan` / `install` 執行，JSON
輸出會包含 `consumerGitignoreLines`：由安裝器擁有的路徑與狀態檔推導出的最小
忽略樣式（不會忽略 `.agents/skills/` 下屬於使用者的自訂技能）。文字輸出僅在
`git check-ignore` 顯示至少有一條樣式尚未被忽略時印出一次建議，絕不自動寫入
`.gitignore`。

<a id="dhpk-install-status"></a>

### 跨 Host 唯讀檢查（`dhpk-install status`）

`dhpk-install status --all [--project-root <dir>] [--scope <project|user|local>] [--offline] [--strict] [--json]`
（以及 `dhpk-install <surface> status [...]`）不對檔案系統進行任何寫入
（`schema: dhpk.install-status.v1`、`mutation.performed: false`）：

- **Scope 與 surface 涵蓋範圍**：檢查全部六個 canonical surface（`claude`、
  `codex-sync`、`codex-native`、`agent-plugin`、`cursor`、`agy-plugin`）、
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
- **Codex 探測逾時**：`codex-native` status 的 `codex plugin list --json --marketplace dhpk` 探測與
  `codex-sync` plan 的 provider check 共用同一個時間預算，預設 30 秒。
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
- 專案同步會在 `affectedPaths` 列出過期項目，訊息也會列出缺少的路徑。
  未知設定檔會以 `UNKNOWN_RECEIPT_PROFILE` 判定失敗。
  在版本已知的 dhpk 原始碼目錄，`verify` 會將 `codex-sync` 和 `cursor` 專案層的
  `SURFACE_STALE` 和 `VERSION_DRIFT` 列為 `CANONICAL_CHECKOUT` 通知。
  其他專案仍會失敗。`status --strict` 仍回報漂移。`verify --upgrade-plan` 保留更新步驟。
- **Exit codes**：預設執行以 `0` 結束（無效參數如裸 `codex` 回傳 `64`）。加上 `--strict`
  時，無診斷且為 `CURRENT`/`ABSENT` 回傳 `0`；存在漂移診斷（`VERSION_DRIFT`、
  `SOURCE_MISMATCH`、`ENABLED_STATE_MISMATCH`、`CACHE_DRIFT`、`SURFACE_STALE`、
  `DUPLICATE_DISCOVERY`、`COLLISION`、`BROKEN_LINK`、`LEGACY_MIGRATED_LINK`、
  `ASSET_RECEIPT_STALE`、`VERSION_PIN_MISMATCH`）回傳 `1`；存在阻擋診斷（邊界阻擋、探測失敗、
  無效 registry 或 receipt、`AMBIGUOUS_TARGETS`）回傳 `2`。Codex 或 Cursor 的專案同步計畫
  若有 `UNOWNED_COLLISION`，status 會回報 `BLOCKED` 並列出各路徑的採用指引。
- **Claude 重複的修復建議**：Claude 的 `DUPLICATE_DISCOVERY` 會依類別列出受影響的 identity，並在 Claude surface 與彙總的 `--all` 結果加入結構化 `remediation[]`。receipt-owned 的專案 binding 與已啟用的 plugin skill 並存時，會得到唯讀 preview 指令與 apply 指令，由 package 內的 `scripts/claude-duplicate-remediation.js` 執行檔承接。preview 為 `node <package-root>/scripts/claude-duplicate-remediation.js --project-root <dir> --preview --json`；apply 改為加上 `--apply`。plugin 項目保留，只撤回 receipt-owned 的 Claude link，共用內容與 Codex、Cursor、AGY 的 binding 不變。該執行檔及其本地 require closure 隨 Repository Marketplace 的 Full/core package 發布，不加入純指引的 Directory Plugin。plugin catalog 無法讀取時，summary 會指向下方的 `CLAUDE_PLUGIN_STATE_UNKNOWN` 復原步驟。dhpk 不擁有的項目或兩個重疊的 plugin 則得到 `command: null` 的 `manual-inspection` 項目；status 不會提供刪除使用者內容的指令。

<a id="dhpk-install-status-remediation"></a>

#### Status 修復建議對照表

status 結果中每個 `DRIFT`、`STALE` 或 `BLOCKED` 的 surface，至少帶一個 `remediation[]` 項目
（共用項目形狀：`kind`、`summary`、`command`）。`--all` 結果中每個項目只出現一次；`CURRENT` 或
`ABSENT` 的 surface 維持 `remediation: []`。項目只指出下一步：一個現在可用的指令，或一個文件章節；
不會指向安裝器以 `NOT_IMPLEMENTED` 拒絕的指令，也不會說明狀態為何發生。status 診斷碼若沒有對應，
守門測試會失敗（`scripts/lib/dhpk-install-status-remediation.js`）。

| 診斷碼 | 項目中的下一步 |
| --- | --- |
| `VERSION_DRIFT`、`CACHE_DRIFT`（`claude`） | `NEWER_THAN_SOURCE` 時請更新 dhpk 原始碼。其他情況請在 Claude Code 執行 `/plugin marketplace update dhpk`，再執行 `/reload-plugins`，然後重跑 status。`dhpk-install claude update` 尚未啟用 |
| `CACHE_DRIFT`（`cursor`） | `dhpk-install cursor update --reset --purge --yes --project-root <dir>`（或 `dhpk-install update --all --reset --purge --yes`），然後重跑 status |
| `VERSION_DRIFT`（`cursor`，user scope） | dhpk 不會自動替換 `dhpk-cursor` 或 `dhpk-agent`。請依照[本機套件升級步驟](#cursor-local-package-upgrade)操作。 |
| `VERSION_DRIFT`（其他 surface，以及 `cursor` project scope）、`CACHE_DRIFT`（其他 surface） | 該 surface 在[跨 Host 安裝與驗證矩陣](#cross-host-installation-matrix)「Update / remove」欄的更新途徑，然後重跑 status |
| `SOURCE_MISMATCH`、`ENABLED_STATE_MISMATCH` | 比對報告中的原始證據（見 [status](#dhpk-install-status)），然後重跑 status |
| `UNMET_SKILL_DEPENDENCY`（Cursor） | 指名的 Cursor 項目刻意不在預設 `common` 選取內。下次 Cursor install/update 加入每個列出的 `--skill <stable-id>` 即可選用並保留既有 overlay，然後重新執行 status |
| `LEFTOVER_ENTRIES` | 專案同步狀態為 `ABSENT`。若 `.codex` 或 `.cursor` 內有 dhpk 備份目錄或收據，此通知會列出未受任何 dhpk 安裝管理的檔案與連結數量。狀態查詢會保留這些項目。 |
| `UNKNOWN_RECEIPT_PROFILE` | 升級計畫會阻擋此項。`verify` 回傳 `1`。檢查收據。執行 `dhpk-install <surface> plan --project-root <dir> --offline --json` 比對設定檔。先還原有效收據再更新。 |
| `SURFACE_STALE` | `codex-sync` 與 `cursor`：`dhpk-install <surface> update --project-root <dir>`；`agy-plugin`：canonical path 以已建置套件執行 `install-agy-plugin.js update`；legacy receipt-owned 安裝則以 `migrate` 取代 `update`。省略 `--source` 時，installer 會退回 `dist/on-demand/dhpk-agy`；查看 `scopes.user.onDemandPackage` 的路徑、狀態和版本。比對安裝、套件和原始碼版本。`CURRENT` 只需更新。`STALE`、`ABSENT` 或 `UNAVAILABLE` 時先以 `bin/dhpk distribution build agy-plugin` 建置。若建置拒絕覆寫套件目錄，先檢查並移走該目錄。其他 surface：上方矩陣 |
| `COLLISION` | `dhpk-install <surface> plan --project-root <dir> --json` 會逐一列出各路徑的 採用（adoption）指引；status 不會覆寫 |
| `DUPLICATE_DISCOVERY` | Claude：「Claude 重複的修復建議」所述項目；Codex（`codex-sync`）：`check-duplicate-discovery.js --host codex`（[檢查 Codex 重複 discovery](#檢查-codex-重複-discovery)），只保留一條啟用路徑；Codex（`codex-native` 與專案 receipt 並存）：三步驟預覽（`codex plugin remove dhpk@dhpk`、開啟新的 Codex session，再執行 `dhpk-install codex-sync update --migrate --yes --project-root <dir>`）；Claude 的項目連到 [Duplicate Discovery](#duplicate-discovery-diagnostics) |
| `CLAUDE_TEXT_PROBE_FAILED`、`CLAUDE_JSON_PROBE_FAILED`、`CLAUDE_JSON_PROBE_UNPARSEABLE` | 在專案目錄執行 `claude plugin list` 或 `claude plugin list --json` 查看錯誤；`--offline` 會略過即時探測 |
| `CODEX_PROBE_FAILED`、`CODEX_PROBE_UNPARSEABLE` | 在專案目錄執行 `codex plugin list --json --marketplace dhpk`（`codex-native`）或 `codex debug prompt-input`（`codex-sync`）查看錯誤 |
| `CODEX_MARKETPLACE_SNAPSHOT_INVALID` | 執行 `codex plugin marketplace upgrade dhpk`。不需要 native plugin 時，`codex plugin marketplace remove dhpk` 會移除殘留的 marketplace |
| `INVALID_CLAUDE_REGISTRY`、`INVALID_CLAUDE_SETTINGS`、`INVALID_CODEX_PLUGIN_REGISTRY` | 檢查診斷中指出的檔案並自行修正或還原；status 不會改寫它 |
| `BROKEN_LINK`、`LEGACY_MIGRATED_LINK` | 檢查診斷中指出的連結；status 不會修復連結 |
| `INVALID_VERSION_PIN`、`VERSION_PIN_MISMATCH` | 檢查 `.claude/dhpk-versions.json`（[Install troubleshooting](basic-operations.md#install-troubleshooting)） |
| `INVALID_ASSET_RECEIPT`、`ASSET_RECEIPT_STALE` | 檢查 receipt；receipt 過期時先預覽 `install-assets.sh ... --plan --json`（[Asset Receipt](#claude-專案資產安裝程式與獨立-asset-receipt)） |
| `AMBIGUOUS_TARGETS`、`FOREIGN_CHECKOUT`、`INVALID_RECEIPT`、`MODIFIED_MANAGED`、`UNOWNED_TARGET`、`UNSAFE_TARGET`、`LEGACY_UNBOUND`（`agy-plugin`） | 自行檢查目標；唯讀的 `install-agy-plugin.js plan` 會顯示證據（[AGY install-path contract](#agy-install-path-contract)） |
| Plan-boundary blocker（`MISSING_FINGERPRINT_ALGORITHM`、`HELD_PROJECTION_JOURNAL` 等） | blocker 本身帶的項目（[boundary remediation](#plan-json-boundary-remediation)） |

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

`install-codex-skills.sh --update --plan --json`、
`install-cursor-harness.sh --update --plan --json`、
`install-agy-plugin.js plan --json` 與
`dhpk-install <codex-sync|cursor> plan --project-root <dir> --json` 共用同一份
fail-closed 邊界輸出信封（`scripts/lib/plan-boundary-envelope.js`）：

- **Verdict 與 exit codes**：`READY`（exit `0`）、`CHANGES_PENDING`（exit `1`）、
  `BLOCKED`（exit `2`，且專案檔案位元組完全維持不變）。
- **信封欄位**：`verdict`、`reasonCode`、`receiptVersion`、`journalVersion`、
  `affectedPaths`、`remediation[]`（每筆含 `kind`、`summary`、`command`、
  `transitionVersion`、`releasesEntries`），以及觸發 fail-closed 阻擋時的 `blockers[]`。
- **邊界過渡指引**：缺少或不支援的 `fingerprint_algorithm`（本版僅讀 `tree-merkle-v1`）
  或舊版 generator 會回報 `MISSING_FINGERPRINT_ALGORITHM`／
  `UNSUPPORTED_FINGERPRINT_ALGORITHM`／`SUPERSEDED_GENERATOR_VERSION`，並提供
  `transitionVersion: "0.69.x"` 或 `--uninstall`（`releasesEntries: true`）。未完成的
  0.72/0.73 Python Host journal（`LEGACY_HOST_JOURNAL`）或 held projection journal
  （`HELD_PROJECTION_JOURNAL`）會回報 `transitionVersion: "0.74.x"` 並建議執行
  `dhpk-install --recover`。已退休的 named-profile receipt 回報
  `LEGACY_PROFILE_UPDATE_UNSUPPORTED`，建議先 `--uninstall` 再重新安裝。

<a id="install-history"></a>

### Install History JSONL

各生命週期入口（`dhpk-install`、`install-codex-skills.sh`、
`install-cursor-harness.sh`、`install-agy-plugin.js`、`install-assets.sh` 與
`install.sh`）每次執行會附加一筆去識別化 JSONL 紀錄（`schema: dhpk.install-history.v1`）：

- **預設路徑**：`$XDG_STATE_HOME/dhpk/install-history.jsonl`；未設定
  `XDG_STATE_HOME` 時為 `~/.local/state/dhpk/install-history.jsonl`。
- **環境變數**：
  - `DHPK_INSTALL_HISTORY_FILE`：覆寫 JSONL 輸出檔案路徑。
  - `DHPK_NO_INSTALL_HISTORY=1`（或 `true`）：停用 Install History 紀錄。
  - `DHPK_INSTALL_HISTORY_DELEGATED=1`：內部去重複旗標，當 `dhpk-install` 委派給
    `codex-cli.js` 時設定，確保單次呼叫只寫一筆紀錄。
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
   實際 target 使用唯讀 adapter plan：Codex `.codex/.dhpk-installed.json`、Cursor
   `.cursor/.dhpk-installed.json`（schema v3）或 AGY receipt-owned plan；並檢查共享的
   `.agents/.dhpk-installed.json` receipt 與 Host bindings。預設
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

`bin/dhpk distribution <surface> <operation>` 是保留 native package surface
的唯一 deterministic package boundary：`agent-plugin`、`cursor-plugin`、
`codex-native` 與 `agy-plugin`。operation 為 `generate`、`preview`、`validate` 與
`verify`；每個 JSON result 都記錄 structural evidence，除非另行執行
client-specific probe，否則明確回傳 `runtime: NOT_RUN`。

只有 Published Package 會 commit：Full Plugin（`dhpk`）與 `dhpk-stacks` 位於
`dist/claude-marketplace/`，純指引的 Directory Plugin（`dhpk-lite`）位於
`dist/claude-directory/package/`，Public Plugin 位於 `dist/plugin/`（`codex-native`）。
Directory submission 在 checkout 外建置。Agent、Cursor 與 AGY package 改為需要時才建置：
`bin/dhpk distribution build <surface>` 會把 package 產生到被 gitignore 的
`dist/on-demand/<name>/`、驗證，並在旁邊寫出
`dist/on-demand/<name>-<version>.tar.gz`。release workflow 對這三個 surface 執行
同一指令並把 archive 附在 GitHub Release，consumer 可直接下載而不必自行建置：

```bash
bin/dhpk distribution build agent-plugin --json
bin/dhpk distribution build cursor-plugin --json
bin/dhpk distribution build agy-plugin --version=0.104.1 --json
bin/dhpk distribution agy-plugin validate --json
```

`build` 與 `generate` 一樣需要乾淨的 source checkout，且只接受 `agent-plugin`、
`cursor-plugin` 與 `agy-plugin`。解開下載的 archive 時，請讓 `dhpk-cursor` 與
`dhpk-agent` 位於同一個目錄。

要檢查尚未提交的來源，可用 `preview` 將 `HEAD` 加上未忽略的工作目錄變更
寫入 checkout 外的暫存輸出。Receipt 會記錄
`publicationMode: preview`、`releaseEligible: false` 與分開的來源／snapshot
識別；正式 validate 與 release gate 預設拒絕此標記。Preview 不是安裝或發布
產物：

```bash
bin/dhpk distribution agent-plugin preview \
  --version=<version> --json
# JSON 回傳的輸出路徑是暫存的；正式驗證會拒絕 preview receipt。
```

Public Plugin 由 Portable Core 的 `dist/plugin/` 建置。Directory submission
輸出寫到 checkout 外的目錄，repository 不追蹤該輸出。

`openai-submission` surface 會從公開 catalog 建立另一份完整 skills-only
candidate。Manifest、checkout 外輸出目錄、receipt 檢查與 submission gate 見
[OpenAI submission guide](./openai-submission.zh-TW.md)。

## OpenAI skills-only Public Plugin

Codex 與 ChatGPT Work 共用的公開 Plugins Directory 是預定日常使用 route。DHPK
listing 目前只是 submission candidate，狀態為 `NOT_PUBLISHED`，尚不能從該目錄安裝。
核准 listing 出現後，請在產品 Plugins Directory 選擇 DHPK，透過產品 plugin manager
安裝；移除時也使用同一個 manager。開始記錄 workflow evidence 前，請開啟新的對話。

Codex CLI 的 `codex plugin add` 與 `codex plugin remove` 管理已設定 marketplace
中的 plugin。對此 repository 而言，local/repository marketplace 僅供開發與測試，不會
發布或取代公開 listing。既有安裝的一次性 migration/cutover executor 尚未交付。下方
Codex project-sync 與 legacy native 指引仍是相容流程，不代表 cutover 已完成。套件驗證
與 release gate 見 [OpenAI submission guide](./openai-submission.zh-TW.md)。

## Codex project-local sync（Supported）

這是 ADR-0045 將退役的舊途徑。新安裝請使用 [native 途徑](#native-codex)。

Prerequisites：Codex project-local loader、POSIX shell，以及上表第一列的
schema-v3 receipt contract。client version 必須等 release evidence 記錄後才算
已建立。

請從 project root 執行。Codex project-local sync 需使用 repository checkout；
已安裝的 Claude plugin 不含 `codex/`。checkout 版本：

```bash
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh
```

此 source-directory projection 預設會把 skill tree 與
`.codex/agents/*.toml` materialize 為實體檔；Codex 必須把後者作為
configuration layer 載入。Supporting asset 預設仍使用 relative symlink，
`--copy` 會一併將它們改為實體檔。安裝後，未指定 `--mode` 或 `--copy` 的後續
`plan`、`install` 與 `update` 會沿用 receipt 記錄的模式。此規則適用於 source-directory materialization；
Codex 直接從 `.agents/skills` 探索 project skill
（[Codex skills](https://developers.openai.com/codex/skills)），因此 installer
不建立逐一 skill 的 `.codex/skills/<name>` link
（[ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md)）。`--update`
會退役先前安裝留下、未變更且由 receipt 擁有的 `.codex/skills/<name>` link 或副本；
在 source checkout 中，若 `.agents/skills` 需要 `npm run sync:local-skills`，
會回報 `COMPATIBILITY_PROJECTION_STALE` 並保留該副本。
`dhpk-install codex-sync status` 不會回報 `COMPATIBILITY_PROJECTION_STALE`；
該警告出現在 `--update`（含 `--dry-run`），當 source checkout 需要
`npm run sync:local-skills`：

```bash
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --copy
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --update
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --migrate --update
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --uninstall
```

變更 skill 選取後，Codex 或 Cursor 升級可能以 `STALE_RECEIPT`（exit 2）停止，並印出
`ACTION REQUIRED: bash <installer> [--copy] --migrate --update --force [--skill <stable-id>]...`。
請照印出的指令原樣執行；此處的 `--force` 只繞過 project-root heuristic。指令會帶上你要求的，
以及 receipt 已記錄的每個 `--skill` overlay；只有要移除該 skill 時才省略。

`codex-sync` 在 ADR-0045 退役前仍支援。在 `install`、`update`、
`migrate` 或 `plan` 操作前，installer 會查詢 `codex plugin list --json --marketplace dhpk`。
若明確回報 `dhpk@dhpk` 已 enabled，操作會在任何寫入前 `BLOCKED`；`--force`
不能繞過這個 gate，但仍可使用 `--uninstall`。若 query 缺少或不受支援，JSON
結果回報 `providerCheck: UNAVAILABLE`，project sync 仍可繼續。Installer 不會
自動移除 global native plugin。

Codex 新安裝使用 `common` 集合，可加入既有 `--skill <stable-id>` overlay。公開 `--profile` 選取已退休。

歷史 named-profile receipt（`minimal`、`full`、`compat-v1`）的 plan、read、uninstall 與 recovery 保留 receipt 儲存的精確範圍，包含已退休 ID；update 在任何 mutation 前回報 `BLOCKED`。沒有 selection metadata 的舊 receipt 維持既有 structural migration 路徑。Current receipt 的普通 `--update` 不受這項歷史限制影響。

`--update` reconcile 舊的 schema-v3 symlink projection 時，未變更且
receipt-owned 的 skill 與 agent link 會轉為實體檔，並記錄新的 ownership
fingerprint。Supporting asset 保留所選 materialization mode，預設為 symlink。
Retargeted、edited 或 unowned path 仍是 collision，不會被覆寫。

`--force` 只繞過 project-root heuristic，不繞過 ownership 或 filesystem
safety。唯一獲准的用法是 installer 自己印出的
`ACTION REQUIRED ... --migrate --update --force`；其他以 `--force` 繞過 ownership 或
fingerprint 檢查的做法仍然禁止。schema-v3 receipt 記錄 stable ID、public name、destination、source、
mode 與 fingerprint。edited、user-owned、retargeted、malformed、ambiguous
或 collision 檔案必須保留並回報。未帶 `--adopt` 的 `--update` 在仍有
collision 時以非零狀態結束，避免把 partial receipt 誤認為 current。

Receipt 與每個 transaction journal 也會記錄 `fingerprint_algorithm`
（`tree-merkle-v1`）：這是與產生的 package fingerprint 共用的單一 directory-tree
recipe，為逐層 Merkle digest，空目錄、檔案 mode 與 root path 都不納入計算。

0.70.0 只接受由 0.69.x 或更新版本寫入的 receipt、journal 與 package。沒有
`fingerprint_algorithm` 的 record 會 fail closed，並以指名該欄位的診斷訊息 block，
且不做任何變更；record 指名其他 algorithm 時亦同。復原方式有兩種：先升級經過
0.69.x 並執行一次 install 或 update（會以 `tree-merkle-v1` 重寫 receipt），或
uninstall 後重新 install。若 marker 缺失或不受支援，`--uninstall` 會移除主機的
receipt，並將所有 entry 列為 Released Entry，保留這些項目的檔案。
與一般解除安裝相同，只有這台主機使用的共用技能會被移除。若
`.agents/.dhpk-installed.json` 也缺少 `fingerprint_algorithm` 或指名不支援的演算法，
`--uninstall` 會將它封存至主機備份目錄中的 `shared-receipt.json`，並保留 `.agents/skills`
（以及 `.cursor/skills`，若存在）；重新安裝前請先將這些目錄移到專案外，或先還原
`shared-receipt.json` 再透過 0.69.x 升級。
請勿跨此界線降版 installer：舊版 installer 無法驗證
`tree-merkle-v1` receipt。從較早 installer 產生的 plan 複製而來的 `--adopt`
會以 `adoption preflight changed` 失敗；請重新 plan。

當 update 或 migration 無法證明某個 receipt entry 的 ownership 時，會將該 entry
釋放（Released Entry，見 `GLOSSARY.md`）：entry 從 receipt 移除，其檔案原地保留且不被更動，輸出
會列出該 entry。釋放不會阻擋該次執行，且 receipt 會以 `tree-merkle-v1` 重寫。
之後該路徑不再有歸屬：若後續執行仍提供該 skill，會回報 collision 並保留檔案；
請重新 `--plan` 再 `--adopt` 以重新納管。link target 與紀錄相符的 symlink-mode
entry 會保留；link target 不符者會被釋放。在 `tree-merkle-v1` install 後手動修改的
destination 屬於 modified collision，不會被釋放。
唯讀 `--plan` 或檢查絕不重寫 receipt。

若 projection stale 或有 unowned collision，先執行唯讀 plan：

```bash
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh \
  --update --plan --json
```

只有 owner 明確批准一個 exact collision，才把 plan 回報的 destination 與
source fingerprint 帶入 adoption。省略 `--copy`，installer 會沿用 receipt
原本的 projection mode，避免重新 materialize 無關的 managed entries：

```bash
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh \
  --update \
  --adopt='skills/flow-guide@<destination-fingerprint>@<source-fingerprint>'
```

adoption 只作用於指定 path，並會在 promotion 前建立可 rollback 的 backup；不會
授權其他 path 或其他 consumer surface。若 plan 後 fingerprint 已改變，command
會在 mutation 前失敗，必須重新 plan。完成後檢查
`.codex/.dhpk-installed.json` 的 `adopted`、`backups` 與 `evidence.paths`，才可
判定 projection 已 current。

先從 consumer project root 驗證已 materialize 的 projection：

```bash
test -f .codex/.dhpk-installed.json
test -z "$(find .codex/agents -type l -print)"
```

上述檢查與 receipt 只證明安裝形態。named-role runtime 在 fresh Codex session
實際派發 projected role 之前維持 `NOT_RUN`；unavailable 或 unknown custom role
都是 non-pass evidence，不能由靜態 installer PASS 取代。派發本身不是 runtime
`PASS`。

Registry canary 必須使用非內建 custom role，並比較其 hyphenated 與 underscored
兩種形式；內建 `explorer` 成功只證明 multi-agent tooling 可用。若 valid Git
checkout 中由實體 TOML 支援的精確 ID 仍回報 `unknown agent_type`，應記錄
`CUSTOM_AGENT_REGISTRY_UNAVAILABLE`、Codex CLI 版本與 bounded redacted
diagnostics，consumer gate 保持 `FAIL`。改 role 名稱、替換 model 或重寫
configuration 都不是 installation remediation。

不能只因缺少 typed collaboration events 就推論
`CUSTOM_AGENT_REGISTRY_UNAVAILABLE`。這個 diagnosis 必須有 fresh trusted
disposable-home probe（由 gate 建立、全新隔離的暫時 `CODEX_HOME`，用來擷取
dispatch）提供 affirmative unavailable-role evidence，或觀察到
`untyped-fallback evidence`（fallback spawn 的觀察結果未帶 `agent_type`）。若
兩者皆無（包括只有文字 `CODEX_DHPK_NAMED_ROLES=PASS` marker 單獨出現），保留
bounded evidence 並回報 generic `FAIL`；collaboration-tool exposure/protocol
另行調查。這個結果既不是 runtime `PASS`，也不是 unavailable-registry
diagnosis。

再從 dhpk checkout 執行 source-check validator。將 `DHPK_ROOT` 設為包含
`scripts/` 與 `tests/` 的 checkout；這些檔案不會複製到 consumer project：

```bash
DHPK_ROOT=/absolute/path/to/dhpk
node "$DHPK_ROOT/scripts/ci/validate-openai-metadata.js" --root "$DHPK_ROOT"
node "$DHPK_ROOT/tests/install-codex-skills.test.js"
```

Rollback 使用 `--uninstall` 或還原已保存的 `.codex/` receipt；不要刪除整個
`.codex/` 目錄。

### 檢查 Codex 重複 discovery

Project-local sync 與 native package 是分開發布、分開取得的
surface，但 runtime activation 互斥。使用 `codex-sync` 的 host 不可同時啟用
`dhpk@dhpk`，否則同一個 public skill name 可能顯示兩次。

<a id="duplicate-discovery-diagnostics"></a>

#### 跨 Host 雙層 Duplicate Discovery 診斷（`check-duplicate-discovery.js`）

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
Remediation 由人決定。若選擇支援的 project sync 路徑，請手動執行
`codex plugin remove dhpk@dhpk`，再啟動新的 Codex session；不要刪除整個
`.codex/` 目錄。若要改用 native 途徑，請先移除 project-local projection。

## Standard Agent Plugin

Prerequisites：實作 Agent Plugins 1.0.0 schema 且有已驗證 loader route 的
client；本 repository 尚未驗證最低 client version。

從 GitHub Release 的 `dhpk-agent-<version>.tar.gz` 取得，或執行
`bin/dhpk distribution build agent-plugin` 建置。`dist/on-demand/dhpk-agent/` 具有 Agent Plugins 1.0.0 root `plugin.json`、
immediate-child `skills/` 及 optional schema-versioned `mcp.json`。Claude/Codex
invocation policy 留在 client-owned metadata；portable skill frontmatter 只含
standard fields 與 nested metadata。

```bash
bin/dhpk distribution agent-plugin validate --json
node scripts/ci/verify-platform-packages.js
```

這些檢查證明 package shape、containment、deterministic fingerprints 與
provenance，不證明 Codex 或 Cursor runtime discovery。

Cursor consumer-runtime evidence 只接受 `cursor-agent` CLI。portable Agent
Plugin route 只允許一個 plugin directory：

```bash
cursor-agent --plugin-dir <agent-package> --mode ask --trust -p <smoke-prompt> --output-format stream-json --stream-partial-output
```

這條 portable route 不得加入 Cursor-native directory、Codex marketplace
命令或 agent-plugins.org 參數。

authenticated release probe 只會在 disposable copy 內暫時加入通過 schema
驗證、由 probe 擁有的 Cursor manifest 與 hook overlay，用來證明單一 package
directory 確實被載入。已發布的 Agent Plugin 仍是 portable `plugin.json` 加上
`skills/` tree，probe 結束時會移除 overlay。若 Agent package 另含 optional
`mcp.json`，Cursor-only attestation copy 會省略這個 Agent-owned 檔案；因此
probe 不宣稱 MCP runtime proof，也不會修改已發布 package。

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
直接從 `.agents/skills/` 探索實體 portable tree（不再預設建立逐一 `.codex/skills/<name>`
link，除非為相容測試明確傳入非 PASS 的 `DHPK_CODEX_CONSUMER_EVIDENCE` 覆寫），而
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
`--claude-plugin-state inactive`）。plugin 各根目錄的版本或 identity 不一致時為
`UNKNOWN`（`PLUGIN_ROOTS_DISAGREE`）；只有 catalog 雜湊不同不算不一致，記錄的雜湊取自
Host 實際讀取的根目錄（`readFromFolder`，否則 `installPath`）。Host
回報的 `enabled` 已實測（Claude Code 2.1.326）是以工作目錄計算的有效值，但 Host 並未
文件化這點。Codex 與 Cursor 安裝程式不做探測，只沿用 receipt 中記錄的撤回。

`--rollback` 會精確還原 snapshot；退回到撤回之前的狀態會在 plugin 仍啟用時重建重複連結，
下一次以 Claude 為目標的執行會再撤回一次。

若以 `CLAUDE_PLUGIN_STATE_UNKNOWN` 停止：

1. 讓 `claude plugin list --json` 能在該專案內正常執行。
2. 若該專案確定沒有啟用 `dhpk@dhpk`，改用 `--claude-plugin-state inactive` 重跑。
3. 把 plugin 更新到 0.69.0 以上，catalog 從該版本開始提供。

### 中斷的安裝與明確復原

Codex 或 Cursor 的 install、update、uninstall 是跨 native installer 與 shared
projection 的同一個 transaction（[ADR-0033](adr/0033-one-projection-journal-owns-install-crash-order.md)）。
installer 把 native 與 shared projection 的步驟記錄在同一個 Projection Journal
（`.agents/.dhpk-projection-journal.json`），並在單一提交點（journal 到達
`published`）同時提交；下一次執行會自動完成或撤銷中斷的 transaction。

- 一個 project lock 讓所有 Codex 與 Cursor 的執行序列化。另一個執行持有該鎖時，
  installer 以 `2` 結束並顯示 `already reconciling this project:
  .agents/.dhpk-install.lock (held by the <host> installer, pid N, ...)`，
  且不更動任何檔案；`DHPK_INSTALL_LOCK_WAIT_SECONDS`（預設 `30`，上限 `3600`；`0` 會立即失敗）
  會先對存活的持有者等待至多該秒數。若該執行已死亡，重新執行 installer
  即會接手並復原其 transaction，或以 `--recover` 執行。因此某個 Host 的執行可能
  撤銷或完成另一個 Host 中斷的 transaction；它會印出 `recovered interrupted
  <host> transaction ...: rolled back|finished`，撤銷後需重新執行該 Host 的
  installer 才會套用。
- 打包的 `harness-setup` 副本與 checkout、plugin cache 執行同一個 JS installer
  （installer 的可讀原始碼模組放在 skill 自己的 `scripts/lib/`），因此取得相同的 project
  lock 與 Projection Journal。Codex 與 Cursor installer 都不需要 `python3`，但必須有
  Node.js。`TRANSACTION_HELD` 不再產生；自 0.75.0 起，0.72 或 0.73 留下未完成的
  transaction（`active` 或 `rollback_incomplete` 的 Python Host journal，或帶有
  `hold` 的 publisher journal）不再被復原：installer 會在變更任何檔案前中止，並指示
  執行 dhpk 0.74.x 的 `--recover`。請先以 0.74.x 執行 `--recover`，再升級。
  降版前請先復原進行中的安裝。
- `dhpk-install --recover` 對兩種舊格式的回報不同。停在 `active` 或
  `rollback_incomplete` 的 Python Host journal（`.codex/` 或 `.cursor/` 的
  `.dhpk-transaction-*.json`）列在 `installerJournals` 下，code 為
  `LEGACY_HOST_JOURNAL`；phase 缺漏或未知者在同處以 `unreadable`（"unsupported
  phase"）列出並附路徑，需人工檢視。帶有 `hold` 的 publisher journal 不會列在那裡：
  它以 `UNSAFE_TRANSACTION` 失敗，顯示於 shared projection 區塊為 `BLOCKED`，並指示
  dhpk 0.74.x。
- 只要存在任何此類會阻擋的 Host journal，`dhpk-install --recover` 就不變更任何內容：
  它略過 projection journal 與 shared projection 的復原（兩者皆回報 `SKIPPED`，
  code 為 `LEGACY_HOST_JOURNAL`），並回傳 `ok: false`，以 `2` 結束。請先以
  dhpk 0.74.x 復原該 Host journal。
- `did not finish rolling back` 會列出剩餘路徑與備份目錄。排除回報的原因後，
  以 `--recover` 執行同一個 installer；它重播 rollback 後即停止，不會安裝。
- `dhpk-install --recover [--project-root DIR] [--json]` 會撤銷 installer journal
  已不存在的 held shared projection（它尚未到達提交點）、在該 installer journal
  仍為 active 時拒絕處理，並列出每個會阻擋的舊版 Host journal。JSON 項目沒有
  `command` 欄位；文字報告則指示以 dhpk 0.74.x 的 `--recover` 復原。只要仍有待處理
  項目就以 `2` 結束。

### 復原 receipt-owned shared skills

若缺少 `.agents/.dhpk-installed.json` 且安裝程式回報 `SHARED_LEDGER_MISSING`，
請將現有的 `.agents/skills` 和 `.cursor/skills` 目錄移到專案外並保留備份。
接著執行畫面列出的 `update --migrate` 指令，依原先記錄的模式與技能重建共用帳本。
若沒有主機 receipt（例如已解除安裝未標記的 receipt），請改執行畫面列出的 `install` 指令，
而非 `update --migrate`。
若 Codex 與 Cursor 都已安裝，移出目錄也會一併移除另一個 Host 的技能，因此之後請對另一個 Host 執行 `update`，再執行它印出的指令。

已啟用的 plugin 提供的 identity 缺少 `.claude/skills/<name>` 連結是預期行為，見
[Claude plugin 與 project binding](#claude-plugin-與-project-binding)。

當 `.agents/skills/` 下原本受管理的 skill 目錄被換成 symlink，或 receipt-owned
檔案遺失時，依此程序處理。更新會拒絕這兩種狀態；只移除 symlink 不會恢復
receipt 完整性。英文版的 [復原程序](platform-installation.md#recover-receipt-owned-shared-skills)
包含列出預期 SHA-256 的唯讀指令。

1. 停止 consumer 專案的 installer 與其他寫入程序。保留目前的
   `.agents/.dhpk-installed.json`、衝突 symlink、其 target 與可用備份，存放於
   managed／discovery tree 之外，並記錄目前 receipt 的 SHA-256。
   若存在 `.agents/.dhpk-installed.transaction.json`，先停止人工復原，透過
   installer 或 `dhpk-install --recover` 處理中斷的 transaction；失敗時保留診斷與
   備份，交由維護者協助。
2. 找到符合**目前 receipt** 所記錄安裝內容的實體 skill 備份，例如替換前保存的
   原始目錄。rollback 目錄是上一版內容，只能作為候選來源；目前 canonical source
   也可能與 generated output 不同。
3. 讀取目前 receipt 的 `managedPaths` 與 `generatedFingerprints`，逐一比較受影響
   skill 下所有備份檔案的 SHA-256，包含 scripts 與 resources。每個檔案必須存在、
   為 regular file、所有父目錄均為實體目錄且沒有 symlink。可用 `sha256sum`，macOS
   用 `shasum -a 256`。這項比對不代表 receipt 真實性已驗證；重試 installer 時
   仍會驗證 sealed receipt。
4. 任一檔案遺失、不安全或 hash 不符時停止，保留 receipt 與 consumer 內容，取得
   符合的備份或維護者協助。現有 `--repair` 處理沒有 lifecycle receipt 的 legacy
   adoption，無法恢復既有 receipt 下的遺失檔案；`--rollback` 也先驗證目前內容。
5. 全部備份檔案符合後，將衝突 symlink 本身移到另一個保存位置，勿跟隨 target。
   已移除 symlink 時保持 destination 不存在。確認 project 下所有父目錄均為實體，
   destination 不存在（包括 dangling link），再將驗證過的 skill 還原至原位置為
   實體目錄與檔案，只還原 receipt 列出的檔案；備份內其他 foreign files 保留在外部。
   重新比對還原檔案的 hash 與 receipt 未變的 hash，保留備份、無關檔案及其他 Host bindings。
6. 在 consumer 專案重試相同 native installer 的 `--migrate --update` 與原本的 selection arguments；驗證與更新
   成功才算完成復原。若回報其他受影響路徑，對該路徑重複比對；receipt 驗證失敗時
   保留診斷。勿刪除 receipt entries 或用 `--force` 繞過 ownership／fingerprint 驗證；唯一獲准的 `--force` 是 installer 印出的
   `ACTION REQUIRED ... --migrate --update --force` 指令。

## Cursor standard Agent Plugin

Prerequisites：具 local plugin loader 的 Cursor desktop client，以及已記錄的
Cursor version；本 repository 尚未驗證最低版本。

Cursor 可用 `dist/on-demand/dhpk-agent/` 取得 portable skills 與 optional MCP：

1. 在 Cursor **Customize → Plugins** 選 reviewed local package，或複製到
   `~/.cursor/plugins/local/dhpk-agent`。
2. Reload window。
3. 在 Cursor plugin view 驗證 discovered skill names 與 MCP entries。

記錄 Cursor version 與 probe output。沒有 supported local loader 或 CLI 時，
維持 `UNAVAILABLE`／`BLOCKED`；不可從此 package 宣稱 native rules、commands、
agents 或 hooks。Cursor desktop GUI、**Customize → Plugins**、desktop
`cursor` binary 與 project-local `.cursor/` 檔案是不同安裝路徑，不是
`cursor-agent` runtime proof。

## Cursor CLI（launch-scoped probe）

Cursor CLI 是獨立於 Cursor desktop plugin loader 的 consumer surface。本指南
中的 **launch-scoped** 是指 `--plugin-dir` 只把 package 傳給單次
`cursor-agent` invocation；它不會安裝或註冊 persistent plugin。目前 CLI help
提供 `--plugin-dir`，但官方 CLI 文件尚未建立 plugin component discovery，
所以在有 versioned consumer probe 成功前，這條 route 是
experimental/conditional。`plugin` subcommand 也沒有 non-interactive
`plugin install` 命令。不可把 `cursor-agent plugin marketplace add` 說成
dhpk 安裝；它只會加入或更新 marketplace index。

Prerequisites：記錄 `cursor-agent --version`、已登入的 Cursor CLI session，
以及本機可讀取兩個 dhpk package。只使用 API key 不構成 consumer-runtime
proof。先確認 authentication：

```bash
cursor-agent --version
cursor-agent status
cursor-agent login  # 只有 status 顯示 Not logged in 時才執行
```

release `--execute` route 只會把 allowlisted Cursor login files 複製到
disposable HOME，並在已驗證的 bubblewrap namespace 中執行有界 client；它在
`--unshare-all` 後加上 `--share-net`，讓 `--mode ask` 能連線，同時隔離 filesystem、
HOME 與 process。不得以 unrestricted execution 取代這條路徑；缺少 bubblewrap
時為 `BLOCKED`，DNS／transport 失敗為 `UNAVAILABLE`，不可誤報成 product
`FAIL`。offline fixture 可要求 `networkMode: disabled`，此時保持斷網，不能升格為
live runtime `PASS`。
若 client 安裝在 home 目錄下，namespace 只 bind 實體 executable directory；只有
需要 absolute sibling library 的可信 Homebrew-style `.linuxbrew` prefix 可作明確例外，
直接位於 home root 或 `.local` 的 executable 會被阻擋。

執行 launch-scoped、read-only probe 時，使用有界 wrapper 並明確傳入兩個
package directory。wrapper 會以有限 timeout 與 output cap 執行下列命令：

```bash
node scripts/release/cursor-agent-probe.js \
  --agent-package "$HOME/.cursor/plugins/local/dhpk-agent" \
  --cursor-package "$HOME/.cursor/plugins/local/dhpk-cursor" \
  --timeout-ms 60000 \
  --max-output-bytes 262144
```

wrapper 實際執行的 launch command 等同於：

```bash
cursor-agent \
  --plugin-dir "$HOME/.cursor/plugins/local/dhpk-agent" \
  --plugin-dir "$HOME/.cursor/plugins/local/dhpk-cursor" \
  --mode ask \
  --trust \
  -p 'Read only. Return exactly: dhpk skills commands agents rules loaded. CURSOR_SMOKE_OK. Do not call tools or edit files.' \
  --output-format stream-json \
  --stream-partial-output
```

`stream-json` 是 newline-delimited 的 machine-readable output。probe 只從 terminal
response event 判定 discovery；prompt/tool frames 僅保留為有界且已 redacted 的
timeout 診斷，不能單獨滿足 runtime `PASS`。

portable Agent Plugin probe 只使用一個 directory：

```bash
cursor-agent \
  --plugin-dir <agent-package> \
  --mode ask \
  --trust \
  -p <smoke-prompt> \
  --output-format stream-json \
  --stream-partial-output
```

wrapper 也會傳 `--trust`，避免 launch-scoped probe 卡在互動式 workspace
確認提示，並忽略 stdin，避免子行程繼承呼叫端 TTY。若要同等的不卡住證據，
不要把等同的 `cursor-agent` argv 貼進互動式 shell。

記錄 exact CLI version、authentication status、package paths 與 probe output。
package validator 只證明 structure 與 provenance；runtime `PASS` 必須由已登入的
`cursor-agent` CLI 實際 discover projection content；在此之前 CLI route 維持
`NOT_RUN` 或 `BLOCKED`。若 CLI 回報 `Authentication required`，在完成 login
前證據是 `BLOCKED`。若缺少 `cursor-agent`，記錄 `UNAVAILABLE`；desktop
`cursor` binary、GUI discovery 與 project-local `.cursor/` installer 都不是
替代證據。missing CLI（缺少 `cursor-agent`）記錄為 `UNAVAILABLE`。`cursor-sync` installer identity row 在未執行 installer runtime
時預期為 `NOT_RUN`，不等於 Cursor consumer-runtime PASS，也不會單獨造成
`NO-SHIP`。但 installer `FAIL` 仍代表 unhealthy，必須調查。若安裝的 CLI 沒有 `--plugin-dir`，記錄 `UNAVAILABLE`，
Cursor desktop GUI、Customize → Plugins、desktop `cursor` binary 與
project-local `.cursor/` 安裝只屬於 setup 或 installer evidence，不能替代已登入
`cursor-agent` 的 runtime proof。
即使要求更大的值，probe 仍強制 5 分鐘 timeout 上限與 4 MiB output 上限。
若 wrapper 回報 `SKIP_INCOMPATIBLE` 且 `timed_out: true`、`no_stdout: true`，
代表 CLI 在期限內沒有任何輸出。目前 `cursor-agent` 沒有非 LLM 的 plugin
list；`--plugin-dir` 加上 `--mode ask` 會啟動可能掛起的完整 session。這是
CLI 限制，不是套件失敗。若 wrapper 回報 `BLOCKED` 且 `timed_out: true` 或
`output_limited: true`，代表沒有產生 consumer result；保留有界、已 redact
的 diagnostic，只能以另一組有限 limit 重試。
wrapper 也會阻擋空白、無效或缺少 capability 的 response；只有包含要求的
dhpk skills、commands、agents、rules 證據，才能記錄為完成的 probe。

若要為 Cursor desktop 建立 persistent local setup，可在
`~/.cursor/plugins/local/` 使用 symlink 或 copy；CLI probe 仍要明確傳入這些
path，更新後重開 Cursor desktop/session：

```bash
mkdir -p ~/.cursor/plugins/local
ln -s /absolute/path/to/dhpk/dist/on-demand/dhpk-agent ~/.cursor/plugins/local/dhpk-agent
ln -s /absolute/path/to/dhpk/dist/on-demand/dhpk-cursor ~/.cursor/plugins/local/dhpk-cursor
```

建立 link 前先確認 target 不存在；不可覆蓋 user-owned plugin。Rollback 只移除
這兩個 dhpk link。

## Cursor Plugin（native components）

Prerequisites：loader 支援 native manifest/components 的 Cursor desktop client，
以及已記錄的 Cursor version；本 repository 尚未驗證最低版本。

native projection 是 `dist/on-demand/dhpk-cursor/`，manifest 為
`.cursor-plugin/plugin.json`。從 GitHub Release 下載 `dhpk-cursor-<version>.tar.gz`
（解壓到 `dhpk-agent` 旁邊），或執行 `bin/dhpk distribution build cursor-plugin`。
首次安裝時，`cp -R` 的目標目錄必須尚未存在。若已存在，請依照[本機套件升級步驟](#cursor-local-package-upgrade)操作。

```bash
mkdir -p ~/.cursor/plugins/local
cp -R dist/on-demand/dhpk-cursor ~/.cursor/plugins/local/dhpk-cursor
```

也可使用 reviewed `.cursor-plugin/marketplace.json` source。Reload Cursor，
不要提交 credential 的 variables，並驗證選取的 `rules/`、`agents/` 與
`hooks/hooks.json`。native agents 以 `${CURSOR_PLUGIN_ROOT}`
定位這個 package 裡的 prompt-defense、trap sheet 與 execution policy，不讀
project-local `.cursor/dhpk/`。外部 worker adapter 透過並排安裝的
`dhpk-agent` skill store 定位
（`${CURSOR_PLUGIN_ROOT}/../dhpk-agent/skills/...`）。portable skills 不會複製到這個 native
package：請安裝 `dist/on-demand/dhpk-agent/` 作為專案唯一的 physical skill store，
再以兩份 provenance 的 stable IDs 互相比對。不要手動建立第二份 `skills/`。
只有明確的 environment-specific matrix overlay 可以加入 Cursor `skills/`，
且該 overlay 必須記錄 transform 與獨立 fingerprint。不支援的 component
為 `SKIP_INCOMPATIBLE` 並記錄 matrix fallback；缺少 Cursor tooling 為
`UNAVAILABLE`。

Rollback 只移除或還原 `~/.cursor/plugins/local/dhpk-cursor` 與其
Cursor-owned receipt，不可刪除 Codex、Claude、project-owned Cursor files 或
portable `dhpk-agent` package。

<a id="cursor-local-package-upgrade"></a>

### 升級複製到本機的 Cursor 套件

對 status 列出的每個過期副本各執行一次，將 `name` 設為 `dhpk-cursor` 或 `dhpk-agent`。
尚未安裝的套件請依首次安裝步驟處理。符號連結只需重新建置，以下指令遇到連結會停止，不做變更。
混合安裝時，只對副本執行以下指令。

`dhpk-cursor` 請執行 `bin/dhpk distribution build cursor-plugin`，
`dhpk-agent` 請執行 `bin/dhpk distribution build agent-plugin`。
也可從 GitHub Release 下載對應的封存檔至 `dist/on-demand/`。將 `X.Y.Z` 改成封存檔的版本。

```bash
name=dhpk-cursor &&
version=X.Y.Z &&
plugins="$HOME/.cursor/plugins/local" &&
backup="$HOME/.cursor/dhpk-backup/before-$version" &&
tar -tzf "dist/on-demand/$name-$version.tar.gz" >/dev/null &&
test -d "$plugins/$name" &&
test ! -L "$plugins/$name" &&
test ! -e "$backup/$name" &&
mkdir -p "$backup" &&
mv "$plugins/$name" "$backup/" &&
tar -xzf "dist/on-demand/$name-$version.tar.gz" -C "$plugins"
```

任一步驟失敗就會停止。`mv` 之前，已安裝的套件保持不變。
若最後一步失敗，請先還原再重試。還原時，若 `~/.cursor/plugins/local/<name>` 存在，
先將它移到 `~/.cursor/plugins/local` 以外，再將
`~/.cursor/dhpk-backup/before-<version>/<name>` 移回 `~/.cursor/plugins/local/`。

升級或還原後，重新載入 Cursor，再執行 `bin/dhpk-install status --all`。

## Cursor project-local sync（Supported）

這是 ADR-0045 將退役的舊途徑。新安裝請使用 [native 途徑](#native-cursor)。

Prerequisites：Cursor project-local loader、POSIX shell，以及上表 Cursor
project-local 列的 schema-v3 receipt contract。client version 必須等 release
evidence 記錄後才算已建立。

此路徑與 `dist/on-demand/dhpk-cursor/`（marketplace／user-scoped plugin）分開。
project-local 檔案只在 installer 執行後出現於 consumer `.cursor/`。native
`.cursor/hooks.json` mapping 不在 v1；此 installer 不會寫入 `hooks.json`。
若 Third-party skills 開啟，Cursor 仍可能從 `.claude/settings.json` 載入
Claude hooks——那是可選相容路徑，不是 v1 owner。

支援路徑的版本 SSOT 是 local packages
`~/.cursor/plugins/local/dhpk-agent` 與
`~/.cursor/plugins/local/dhpk-cursor`，加上 project-local schema-v3
receipt `.cursor/.dhpk-installed.json`。Cursor 也可能在
`~/.cursor/plugins/cache/dhpk/dhpk/<hash>/` 留下 marketplace hash
cache。local packages 更新後，該 cache 的 `plugin.json` 仍可能停在舊版；
它不是 SSOT，不可當成已安裝版本。
`install-cursor-harness.sh --update --plan --json` 在 cache manifest
version 與 local packages 或 planned `plugin_version` 不一致時，會回報
`warnings[].code = cursor_marketplace_hash_cache_drift`。請在 Cursor UI
停用或移除 marketplace dhpk plugin，只保留 local packages 與
project-local receipt。除非 Cursor 已卸載該 marketplace plugin，否則不要
手刪 hash cache。

請從 project root 執行。Cursor project-local sync 需使用 repository checkout；
已安裝的 Claude plugin 不含 `cursor/`。checkout 版本：

```bash
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh
```

installer 使用 project-root heuristic，預設建立相對 symlink，並支援 `--copy`。安裝後，未指定 `--mode` 或 `--copy` 的後續 `plan`、`install` 與 `update` 會沿用 receipt 記錄的模式：

```bash
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh --copy
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh --update
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh --migrate --update
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh --uninstall
```

變更 skill 選取後，Codex 或 Cursor 升級可能以 `STALE_RECEIPT`（exit 2）停止，並印出
`ACTION REQUIRED: bash <installer> [--copy] --migrate --update --force [--skill <stable-id>]...`。
請照印出的指令原樣執行；此處的 `--force` 只繞過 project-root heuristic。指令會帶上你要求的，
以及 receipt 已記錄的每個 `--skill` overlay；只有要移除該 skill 時才省略。

Cursor 新安裝同樣使用 `common`，支援既有 additive `--skill` overlay，拒絕公開 `--profile`。歷史 named-profile receipt 的 read、plan、uninstall、recovery 保留精確 stored scope，update 在 mutation 前 `BLOCKED`；未標註舊 receipt 使用既有 structural migration 路徑。新選取中的 unknown、retired、deprecated、duplicate 或 surface 不相容 ID 會在修改 `.cursor/` 前拒絕。

`--force` 只繞過 project-root heuristic，不會繞過 receipt ownership 或 path
safety。唯一獲准的用法是 installer 自己印出的
`ACTION REQUIRED ... --migrate --update --force`；其他以 `--force` 繞過 ownership 或
fingerprint 檢查的做法仍然禁止。schema-v3 receipt 記錄 stable ID、public name、destination、source、
mode 與 fingerprint。已編輯、user-owned、retargeted、malformed、ambiguous 或
colliding 的檔案會被保留並回報。未帶 `--adopt` 的 `--update` 在仍有
collision 時以非零狀態結束，避免把 partial receipt 誤認為 current。

Cursor 的 receipt 與 journal 遵循上方 Codex 相同的 `fingerprint_algorithm` 規則
（同一個 installer 程式）。

對 stale 或 unowned projection，先檢查再變更：

```bash
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh \
  --update --plan --json
```

Planning 是唯讀。若 owner 核准一個精確 collision，把兩份 fingerprint 複製到
explicit adoption request。省略 `--copy`：installer 會保留 receipt 既有
projection mode：

```bash
bash /path/to/dhpk/scripts/hooks/install-cursor-harness.sh \
  --update \
  --adopt='skills/flow-guide@<destination-fingerprint>@<source-fingerprint>'
```

Adoption 以 path 為範圍，並在 promotion 前建立可 rollback 的 backup。fingerprint
若已變更，命令會在 mutation 前失敗；請重新 plan。將 projection 視為 current
前，先檢查 `.cursor/.dhpk-installed.json`。

從 consumer project root 驗證：

```bash
test -f .cursor/.dhpk-installed.json
```

source-check validator 必須從 dhpk checkout 執行。將 `DHPK_ROOT` 設為擁有
`scripts/` 與 `tests/` 的 checkout；這些檔案不會複製到 consumer project：

```bash
DHPK_ROOT=/absolute/path/to/dhpk
node "$DHPK_ROOT/scripts/ci/validate-cursor-sync.js"
node "$DHPK_ROOT/tests/install-cursor-harness.test.js"
```

Rollback 使用 `--uninstall` 或還原已儲存的 `.cursor/` receipt。不要刪除整個
`.cursor/` 目錄。`dhpk-install cursor install|update|uninstall --project-root <dir>`
執行的是與此 bash script 相同的 installer。

## AGY／Antigravity CLI plugin（Experimental）

這個 receipt-owned 套件是 ADR-0045 將退役的舊途徑。新安裝請使用 [native 途徑](#native-agy)。

`manifests/distribution-inventory.json` 中的 package tier 為 `supported`；此標題的「Experimental」指 runtime evidence，仍與 package 及 discovery evidence 分開。

AGY projection 是獨立的 owner-scoped package。它把 canonical agent
frontmatter 轉進 package，不改 canonical `agents/`。產生出的 agents 以
package 內的 plugin-relative `agent-traps/` 路徑定位 prompt-defense 與 trap
sheet，不使用 `${CLAUDE_PLUGIN_ROOT}`。此 package 不再 commit：請從 GitHub Release 下載並解開
`dhpk-agy-<version>.tar.gz`，或在乾淨 clone 執行
`bin/dhpk distribution build agy-plugin`，會寫出被 gitignore 的
`dist/on-demand/dhpk-agy/` 目錄。省略 `--source` 時，`install-agy-plugin.js`
會退回該目錄。若該目錄不存在，先以 `bin/dhpk distribution build agy-plugin`
建置；過期的本機建置可能裝到較舊版本。請直接安裝建置出的 package：

```bash
node scripts/ci/install-agy-plugin.js install \
  --source dist/on-demand/dhpk-agy \
  --json
```

### AGY install-path contract

path contract 版本固定在 `manifests/distribution-inventory.json`，並記錄每條路徑的實測 AGY 版本。
AGY 1.5.32 實測的 canonical path 是 `$HOME/.gemini/config/plugins/dhpk/`；較早的
`$HOME/.gemini/antigravity-cli/plugins/dhpk/`（AGY 1.4.12 實測）仍保留為 legacy candidate，供唯讀偵測與
明確 migration 使用。新的預設安裝一律使用 canonical path。仍留在 legacy path 的
receipt-owned 安裝回報 `DRIFT`（`LEGACY_MIGRATED_LINK`）。

證據（agy 1.5.32）：`agy plugin list` 列出安裝於
`~/.gemini/config/plugins/dhpk/` 的 receipt-owned 套件，新 session 會從該目錄載入 dhpk skills。
同一批檔案放在 `~/.gemini/antigravity-cli/plugins/dhpk/` 則不會被載入。

證據（agy 1.4.12，2026-11-01 探測）：`agy agents` 列出當時以 receipt-owned 方式安裝於
`~/.gemini/antigravity-cli/plugins/dhpk/` 的全部 agent（該安裝早於 `qa-executor` 與 `docs-writer`），而 `agy plugin list`
回傳 `[]`。這個空清單描述的是 AGY 1.4.12 的 agent discovery，不是 AGY 1.5.32 的 skill 載入。宣告 `model: flash_lite` 的 agent
在 runtime 成功執行，儘管 vendor subagent 頁面只列出 `inherit`、`flash`、`pro`。
宣告 MCP tool 但其 server 未在 agy 註冊的 agent 會無法啟動，因此產生的 package
會移除所有 server 未在 package 內宣告的 MCP tool。

預設的 `plan` 與 `status` 是唯讀操作。receipt-owned legacy installation 會
回報 `LEGACY_OWNED`；canonical 與 legacy 同時存在時回報
`BLOCKED`／`AMBIGUOUS_TARGETS`。唯讀命令不會 adoption、刪除或覆寫 target：

```bash
node scripts/ci/install-agy-plugin.js plan --source dist/on-demand/dhpk-agy --json
node scripts/ci/install-agy-plugin.js status --source dist/on-demand/dhpk-agy --json
```

要搬移 receipt-owned legacy installation，必須明確使用 transactional
`migrate`。它會先 staging／驗證 canonical package，再移除 legacy 的
receipt-owned files；promotion 或移除失敗時會 rollback canonical，保留 legacy：

```bash
node scripts/ci/install-agy-plugin.js migrate \
  --source dist/on-demand/dhpk-agy --json
```

只有 owner 明確操作特定 target 時才使用 `--target <dir>`。explicit target
不會被推論為 canonical，仍會套用相同的 receipt、collision、physical path
與 rollback 檢查。

Maintainer 可在 clean checkout 建置並驗證 package（build 也會在旁邊寫出 release archive）：

```bash
bin/dhpk distribution build agy-plugin --version=0.104.1 --json
bin/dhpk distribution agy-plugin validate --json
```

若要在本機產生但不修改 checkout，請使用外部 staging path，並對同一份
package 執行 validate 與 install：

```bash
bin/dhpk distribution agy-plugin generate \
  --output /tmp/dhpk-agy-staging --version=<version> --json
bin/dhpk distribution agy-plugin validate \
  --output /tmp/dhpk-agy-staging --json
node scripts/ci/install-agy-plugin.js install \
  --source /tmp/dhpk-agy-staging \
  --json
```

只在文件化的 user path 安裝、更新與移除 receipt-owned package。若 target
有 foreign file 或 changed owned file，視為 collision 並保持原檔：

```bash
node scripts/ci/install-agy-plugin.js install \
  --source dist/on-demand/dhpk-agy --json
node scripts/ci/install-agy-plugin.js update \
  --source dist/on-demand/dhpk-agy --json
node scripts/ci/install-agy-plugin.js plan \
  --source dist/on-demand/dhpk-agy --json
node scripts/ci/install-agy-plugin.js status \
  --source dist/on-demand/dhpk-agy --json
node scripts/ci/install-agy-plugin.js rollback \
  --json
```

`plan` 與 `status` 都是唯讀操作，會回報 source／target version、receipt
ownership、physical `.git` marker，以及有界的 same／changed／missing 檔案證據。
若 physical Git checkout 沒有相符的 AGY receipt，分類為
`FOREIGN_CHECKOUT` 並回傳 `BLOCKED`；owner 必須自行備份、移動或退役該
checkout，之後才能 clean install。診斷不會自動 migration、adoption、覆寫或
移除 foreign target。

安裝與必要資源由既有 [consumer-gate](../scripts/release/consumer-gate.js) 及 AGY adapter 驗證。可使用下列指令驗證生成的 AGY native plugin package 結構：

```bash
bin/dhpk distribution agy-plugin validate --json
```

此指令回報 deterministic package structure，native runtime 維持 `NOT_RUN`。`agy-project` platform probe 適用於具有合法 shared projection 與 receipt 的 consumer project root。

原生 discovery、模型及 Subagent runtime 只在改動對應整合或明確請求時執行；未執行維持 `NOT_RUN`，缺少能力維持 non-pass。安裝 receipt、static manifest 或 discovery listing 不能當作 runtime `PASS`。歷史 AGY 1.1.13 的 loader 限制與研究結果維持原證據狀態。rollback／uninstall 只移除 receipt-owned 且 fingerprint 相符的檔案，保留 user-owned 與 foreign content。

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
rollback、`generated/` -> `dist/` marketplace 遷移、Cursor 本機連結驗證、AGY
Package Receipt 更新／回滾，以及雙層 Duplicate Discovery。`--offline` 會誠實保留
即時探測為 `NOT_RUN`／`UNAVAILABLE` 而非偽造 `PASS`；僅在明確授權即時 CLI 驗證時使用
`--execute-live`。支援 `--out-file <path>` 以 `0600` 權限寫出結果。
