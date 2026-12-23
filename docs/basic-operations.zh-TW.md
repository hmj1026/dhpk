# 基本操作

> **語言**： [English](./basic-operations.md) · **繁體中文**

## 驗收適用性

已安裝結構與選定生命週期檢查是預設驗收邊界。CLI 存在不代表 native runtime
已執行；只有受影響的整合、啟用缺陷或明確要求才觸發 native 檢查。操作紀錄要
保留 `NOT_RUN`、`UNAVAILABLE` 與 `BLOCKED`。

本頁說明 dhpk 的操作生命週期：安裝、日常指令流程、自動 Review 週期，以及
如何將既有專案遷移到 dhpk。Codex/Cursor 的安裝、狀態與回滾細節請看
[平台安裝 SSOT](./platform-installation.zh-TW.md)；完整的 `userConfig` 旋鈕請看
[`docs/configuration.zh-TW.md`](./configuration.zh-TW.md)。

## 決策階梯

`manifests/install-profiles.json` 的 `common` collection 是唯一主要安裝預設。
目前 Host 路徑、支援狀態與 receipt 管理由[平台安裝 SSOT](./platform-installation.zh-TW.md)
說明。Static package evidence 不等於 runtime evidence；在對應 consumer 被實際觀察前
應記錄 `NOT_RUN`、`BLOCKED` 或 `UNAVAILABLE`。

安裝或啟用問題先檢查 repository／session 狀態、確認已安裝的 surface，再選擇
受支援的 Host 路徑。環境已確認時，重用仍有效的證據，直接呼叫已知的任務 owner。
Claude 用 `/dhpk:<name>`，Cursor 用同步的 skill，Codex 用 `$<name>`
（沒有 `/dhpk:*` command）。`flow-guide` 提供可選導覽；`flow-drive` 實作已確認
任務。依消費專案的 Project Convention 執行，回報證據與下一步。Plugin 管理
（`claude plugin …`、`codex plugin …`）不會呼叫 skill。

行為 SSOT 包括 [`rules/execution-policy.md`](../rules/execution-policy.md)、
[`docs/configuration.zh-TW.md`](./configuration.zh-TW.md)、
[`docs/skill-platform-migration.zh-TW.md`](./skill-platform-migration.zh-TW.md)、
[`docs/distribution-surfaces.zh-TW.md`](./distribution-surfaces.zh-TW.md)、
[`distribution-inventory.json`](../manifests/distribution-inventory.json)、
[`scripts/install.sh`](../scripts/install.sh)、支援的
[`install-codex-skills.sh`](../scripts/hooks/install-codex-skills.sh)，以及支援的
[`install-cursor-harness.sh`](../scripts/hooks/install-cursor-harness.sh)。OpenSpec
變更提案、specification 與 task 證據位於 `openspec/changes/`；validator 通過不等於
版本控制交付完成。

當目的地不清楚且工作會跨 session，先記錄 wayfinder checkpoint：候選目的地、
目前 frontier，以及一個下一步決策。單一 session 且目的明確的請求直接進入路由。

不知道先用哪一個入口時，先看：
[技能與 Slash Command 快速速查（非專業版）](./skill-command-cheat-sheet.zh-TW.md)（[English](./skill-command-cheat-sheet.md)）。

## 分發面政策

dhpk 刻意提供多個不同支援等級的 surface：

| Surface | 等級 | 意義 |
|---|---|---|
| Claude marketplace | Supported | 主要 consumer 安裝與更新路徑。 |
| `claude --plugin-dir` | Development-only | Working-tree 迭代，不是 release channel。 |
| `scripts/install.sh` | Convenience wrapper | 執行 Claude 安裝契約，不是另一個分發管道。 |
| Codex native plugin | 支援的原生途徑 | Codex 的首選，subagents 以 `$dhpk-setup` 安裝（[指令](#native-routes)）。 |
| Cursor native plugin | 支援的原生途徑 | Cursor 的首選：複製 `dist/plugin/`（[指令](#native-routes)）。 |
| AGY `agy plugin install` | 支援的原生途徑 | AGY 的首選（[指令](#native-routes)）。 |
| `install-codex-skills.sh` | Supported | ADR-0045 將退役的舊 Codex project sync；runtime activation 與 native `dhpk@dhpk` plugin 互斥。 |
| `install-cursor-harness.sh` | Supported | ADR-0045 將退役的舊 Cursor project-local sync（`.cursor/`）。 |
| OpenAI Public Plugin Directory | Submission candidate（`NOT_PUBLISHED`） | 平台核准並發布後，才是 Codex 與 ChatGPT Work 的預定日常路徑；local/repository marketplace 只供開發與測試。 |
| Antigravity / AGY sync | Adapter/package | Antigravity project skills 使用 `.agents/skills` mapping，rules/workflows 仍在 `.agent`；AGY 使用原生 plugin package 與 validator。 |

OpenAI Public Plugin 尚未出現在公開目錄。發布前，僅在現有流程仍適用時使用下方的
supported 與 compatibility 程序。公開 listing 發布後才成為預定日常路徑；一次性舊安裝
cutover executor 尚未交付。native Codex marketplace 是另一個
package；local repository marketplace 不會發布 OpenAI listing。詳見
[提交準備 SSOT](./openai-submission.zh-TW.md)。

Plugin 管理指令（`claude plugin …`、`codex plugin …`）與 skill invocation 分開。
每個 host 只選一條 Codex runtime route：native plugin，或舊的 project-local
`codex-sync`，不可兩者併用。
Claude workflow 從 `/dhpk:flow-guide`、`/dhpk:flow-drive` 或明確 family skill
進入；Cursor 在 `install-cursor-harness.sh` 之後使用同步的 skill；Codex 在
project-local `.codex/` 同步後從 `$flow-guide`／`$flow-drive` 進入（Codex 沒有
`/dhpk:*` command）。

## 安裝

<a id="native-routes"></a>

### Codex、Cursor、AGY：優先使用 native 途徑

在 checkout 或 release 原始碼封存檔的根目錄執行。細節與證據：
[平台安裝](./platform-installation.zh-TW.md#native-codex)。

Codex，**支援的原生途徑**（安裝後在 session 執行 `$dhpk-setup`）：

```bash
codex plugin marketplace add <checkout>          # 安裝
codex plugin add dhpk@dhpk
codex plugin remove dhpk@dhpk && codex plugin add dhpk@dhpk   # 更新
codex plugin remove dhpk@dhpk && codex plugin marketplace remove dhpk   # 移除
```

更新後再執行一次 `$dhpk-setup`；移除前先執行 `$dhpk-setup uninstall`。

Cursor，**支援的原生途徑**（安裝時目標目錄必須不存在）：

```bash
mkdir -p ~/.cursor/plugins/local
cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # 安裝
rm -rf ~/.cursor/plugins/local/dhpk && cp -R dist/plugin ~/.cursor/plugins/local/dhpk   # 更新
rm -rf ~/.cursor/plugins/local/dhpk              # 移除
```

AGY，**支援的原生途徑**：

```bash
agy plugin install dist/plugin                                  # 安裝
agy plugin uninstall dhpk && agy plugin install dist/plugin     # 更新
agy plugin uninstall dhpk                                       # 移除
```

### Claude Code

dhpk 遵循標準的 [Claude Code plugin distribution model](https://docs.claude.com/en/docs/claude-code/plugins)：
同一個 marketplace + manifest 提供兩個 surface，請選擇適合自己的方式：

- **Terminal** — `claude plugin marketplace add …` / `claude plugin install …`
- **Claude Code session 內** — `/plugin marketplace add …` / `/plugin install …`
  （或互動式 `/plugin` browser）

兩個 surface 都讀取本 repository 的 `.claude-plugin/marketplace.json`，結果相同。

### Path A — GitHub（推薦）

不需要 clone，適合一般使用者。

GitHub marketplace 使用目前選定的 common 預設集合。Claude 安裝、更新、
migration、receipt 與 collision 的操作程序由[平台安裝 SSOT](./platform-installation.zh-TW.md)管理。

```bash
# Terminal
claude plugin marketplace add hmj1026/dhpk
claude plugin install dhpk@dhpk
```

```text
# …或在 Claude Code 內
/plugin marketplace add hmj1026/dhpk
/plugin install dhpk@dhpk
```

可用 `--config` 旗標預先設定 config（也可以安裝後透過 `/dhpk:harness-setup` 互動回答）：
完整旋鈕請看 [`docs/configuration.zh-TW.md`](./configuration.zh-TW.md)。

```bash
claude plugin install dhpk@dhpk \
  --config modules=php-8.x,laravel-11,phpunit-11,library-author \
  --config hook_profile=standard
```

若要固定 release，請把 marketplace 固定到某個 tag，見[平台安裝 SSOT](./platform-installation.zh-TW.md)。`claude plugin install` 接受 `<plugin>@<marketplace>`，沒有獨立的版本參數。
可用 stack／版本以 `manifests/module-catalog.json`（SSOT）為準，整理好的 bundle
位於 `manifests/install-profiles.json`。Docker 前置條件請看
[`docs/docker-setup.zh-TW.md`](./docker-setup.zh-TW.md)。

安裝後可隨時重新設定：

```text
/dhpk:harness-setup           # 重新回答相同問題
/dhpk:harness-setup --show    # 顯示目前有效設定
```

### Path B — Local clone + interactive installer

需要在 Claude 外的 shell 執行 wizard，或正在修改 plugin source 時使用。
這是便利／開發路徑，不是第二個 release channel。**必須先 `git clone`**，因為
installer 位於 repository 內。

```bash
git clone https://github.com/hmj1026/dhpk ~/projects/dhpk
claude plugin marketplace add ~/projects/dhpk
bash ~/projects/dhpk/scripts/install.sh        # interactive (gum / python3 fallback)
```

未選 stack module 時，installer 使用目前選定的 common 預設集合。[平台安裝
SSOT](./platform-installation.zh-TW.md)負責目前 Host 安裝／更新／移除指令與
receipt 行為；本指南保留 local-clone 作為開發入口。

請使用以下 source gate 驗證 local checkout：

```bash
node scripts/ci/validate-plugin.js
node scripts/ci/validate-skills.js --strict
```

這些指令只驗證 repository source，不代表 official consumer。Claude marketplace 指向
`dist/claude-marketplace/package` 這個實體 package；它在進入 marketplace cache 前排除
development-only 的 root `CLAUDE.md`。請用以下指令確認生成物沒有 drift：

```bash
node scripts/ci/gen-claude-marketplace-package.js --check
```

Claude CLI 可用時，release consumer gate 會驗證 staged package；如果
`claude plugin list --json` 回傳 `installPath`，也會再執行
`claude plugin validate <installed>/.claude-plugin/plugin.json --strict` 驗證 installed cache。
installed-cache 檢查的 official non-zero 結果會阻擋完成；若 CLI 沒有回傳 `installPath`，會記錄
`NOT RUN` 警告並回傳 `FAIL`，阻擋完成，不得宣稱 official PASS。CLI 不可用時同樣記錄
`NOT RUN`，不要宣稱 official PASS。

若要在 plugin 開發時直接使用 working tree、避免反覆 reinstall，請看
[§ 開發](#開發)。

### 更新／移除

```bash
# user scope 安裝（CLI 預設）
claude plugin update -y dhpk@dhpk
# project scope 安裝
claude plugin update --scope project -y dhpk@dhpk
claude plugin uninstall dhpk@dhpk      # 移除 plugin
claude plugin marketplace remove dhpk  # 移除 marketplace 設定
```

請使用安裝 plugin 時相同的 scope。更新指令預設使用 user scope，因此
project scope 安裝必須加上 `--scope project`；在非 TTY 或 CI 環境請使用
`-y`／`--yes` 跳過確認提示。

在 Claude Code 內也可使用 `/plugin update dhpk@dhpk`、`/plugin uninstall dhpk@dhpk`、
`/plugin marketplace remove dhpk`。

使用支援的 Codex projection 時，先更新 Claude，再從持久 checkout 重新整理
project-local 檔案。已安裝的 Claude plugin 不含 `codex/`。請設定
`DHPK_ROOT=/absolute/path/to/dhpk`，不要把 ephemeral marketplace cache path 寫進
project command。

```bash
claude plugin update -y dhpk@dhpk
DHPK_ROOT=/absolute/path/to/dhpk
bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh" --update
```

若 project 有舊版 Codex receipt 或未加 dhpk prefix 的 skill directory，先明確 migrate：

```bash
DHPK_ROOT=/absolute/path/to/dhpk
bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh" --migrate --update
```

`--migrate` 只接管 legacy source 完全相符且 receipt-owned、未修改的 destination。
User-owned、已編輯、retargeted、格式錯誤或 ambiguous 的 entry 會保留並報告。
`--force` 只略過 project-root heuristic，不會繞過 ownership、collision、symlink、
containment 或 modified-file safety。`--uninstall` 只移除 receipt-owned 且未修改的 entry。
完整 rename／merge／rollback 請看 [`skill-platform-migration.zh-TW.md`](./skill-platform-migration.zh-TW.md)。

要移除兩個 surface，依相反順序執行：plugin root 還在時，先在每個 project 以
`--uninstall` 移除 Codex projection，再執行 `claude plugin uninstall dhpk@dhpk`，最後
視需要移除 marketplace。這也適用於 copy mode。

### 安裝疑難排解

| 症狀 | 常見原因 | 修正 |
|---|---|---|
| `marketplace add` 說找不到 path | Path B 忽略了 `git clone` | 先執行 `git clone https://github.com/hmj1026/dhpk ~/projects/dhpk`，或改用不需 clone 的 Path A |
| `claude plugin install dhpk@dhpk` 說找不到 marketplace | `marketplace add` 未執行或已移除 | 重做所選 path 的 `marketplace add` |
| 安裝後沒有 `/dhpk:*` 或 hooks | session 在安裝完成前已載入 skill list | Claude Code 內執行 `/reload-plugins` 或重啟 session |
| `claude plugin list` 有 dhpk 但沒有 `/dhpk:harness-setup` | plugin 已安裝但 disabled | `claude plugin enable dhpk@dhpk`（或 `/plugin enable dhpk@dhpk`） |
| `install.sh` 顯示找不到 `gum`／`jq` | 可選 UI dependency 缺少 | script 會 fallback 到 plain shell／`python3`；需要較好介面時再安裝 `gum`、`jq` |
| skill description 在 `/doctor` 被截斷或消失 | modules 太多造成 skill-listing budget overflow（module skill 不論 `modules` 都會列出，[#12](https://github.com/hmj1026/dhpk/issues/12)） | 提高 `settings.json` 的 `skillListingBudgetFraction`（約 1% 可改 `0.02`–`0.03`），減少 modules，或在不需要時用 `/plugin` 停用整個 plugin |
| version advisory 要更新 `.claude/dhpk-versions.json`，但它是 symlink | Write tool 不接受 symlink target | 執行 `realpath .claude/dhpk-versions.json`，把驗證後 entry 寫入 real path；`scripts/version-diff.sh` 也會印出安全指示 |

## 常見工作流

依日常開發尚缺的結果，選擇能提供該結果的能力：

```text
missing outcome → owning workflow or method → applicable evidence → next action
```

當知道目標但尚未決定調度哪項能力時，Claude 使用 `/dhpk:flow-guide`，Codex 使用 `$flow-guide`，Cursor 使用同步的 skill。明確已知特定任務時，可直接呼叫專案技能。

快速查閱清單可參考：[技能與 Slash Command 快速速查（非專業版）](./skill-command-cheat-sheet.zh-TW.md)。

### 任務情境<a id="task-scenarios"></a>

依目標、風險、依賴與手上已有證據選入口。這四例不是四份五步流程。檔案數量
不會自動啟動 OpenSpec、`flow-guide` 或整套管線。計畫、診斷、審查或驗證只要
仍適用就直接重用，不因案例列出某個具名代理就重跑。

技能能獨立使用，仍需要 Host 能力與已聲明的必要資源。缺可選輔助技能不應自動
阻塞。缺必要能力時精確回報 `BLOCKED`、`UNAVAILABLE` 或 `NOT_RUN`，不要默默
改走別條路。可否獨立安裝依 dependency-closure 與分發契約判定；複製完整
canonical skill directory，並確認其聲明的 Host capability 與必要資源。

`flow-guide` 是唯讀建議；`flow-drive` 是 explicit native task/help entry。以下案例都不授
權 commit、push、merge 或 deploy。Claude 用 `/dhpk:<name>`；Codex 在
project-local sync 之後用 `$<name>`；Cursor 用同步的 skill。完整
Host 語法見 [README — 你會得到什麼](../README.zh-TW.md#你會得到什麼) 與
[Codex skill 用法](./codex-skill-usage.zh-TW.md)。

若這次有派發子代理，人工檢視一份代表性交接即可：必要輸入、讀寫範圍與工具、
預期輸出、驗收方式，以及前序已確認結論。仍適用的上下文直接沿用；缺關鍵資料
就明確阻塞。不要求每個案例都派發子代理。

#### 修 bug

單技能起步：先診斷。

- **輸入**：仍缺原因的失敗現象（錯誤、失敗測試、或 log）。
- **入口**：`/dhpk:failure-diagnose <symptom>`。
- **產物**：可證偽的原因。原因確認後，有界修復（`tdd-workflow` 或
  `/dhpk:flow-drive <confirmed-spec>`）加上同一行為的驗證。
- **完成**：原現象已被解釋，且同一項檢查通過。
- **阻塞**：沒有重現證據，或檢查所需的 Host／runtime 缺失。
- **可跳過**：入口已是 `code-trace` 或 `flow-drive` 時不必再跑
  `flow-guide`；已知原因的修復不必 OpenSpec；審查／驗證證據若仍對應此
  diff 就不必重跑。

#### 新增功能

按需串接：實作已確認契約。

- **輸入**：已確認的需求與驗收條件。
- **入口**：`/dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id>`。
- **產物**：符合驗收的實作，再對**最終** diff 做適用審查與驗證。
- **完成**：最終 diff 上的驗收檢查通過；被觸發路徑的必要審查仍有效。
- **阻塞**：缺少驗收條件；必要能力不可用；未明確呼叫 `flow-drive`
  （它是 explicit-only）。
- **可跳過**：已有充分規格時不必 OpenSpec；實作 owner 已知時不必
  `flow-guide`；非必要資源的可選技能。檔案數量不會啟動這條鏈。

#### 舊系統變更

在相容契約下做最小修改。

- **輸入**：版本或相容限制，以及必須保留的行為。
- **入口**：擁有該契約的 family skill（例如
  `/dhpk:legacy-characterization-tests` 或作用中的 stack module），或把該契約當
  成 confirmed spec 交給 `/dhpk:flow-drive`。
- **產物**：保留契約的最小 diff，加上必要回歸證據。
- **完成**：相容行為仍成立；必要回歸仍有效。
- **阻塞**：相容契約不明，或無法證明它的 runtime 缺失。
- **可跳過**：功能交付規劃、OpenSpec，以及最終 diff 未觸發的 reviewer。

#### 準備 PR

重用證據；會改檔的檢查先跑完，再審查最終 diff。

- **輸入**：選定變更，加上仍適用的計畫、診斷、審查或測試證據。
- **入口**：完成專案要求的會改檔檢查（例如 `/dhpk:precommit` 或專案
  格式化），再補齊**該** diff 缺少的審查證據。重用仍適用的充分證據，
  呼叫 `/dhpk:create-pr`（預設 dry-run；`--execute` 才建立 PR）。
- **產物**：最終 diff、受影響路徑的有效證據，以及 `gh pr create` 指令或
  PR URL。
- **完成**：此 diff 的必要 gate 仍有效，且任何已建立的 PR 都在你的要求，或使用者／專案常設指示的授權範圍內。
- **阻塞**：會改檔的檢查失敗，或後續修改讓審查／驗證證據過期。
- **可跳過**：不必重跑所有 reviewer；已定案的原因不必再診斷；不必
  OpenSpec。審查後若又改檔，只重查受影響證據。`create-pr` 不會
  commit、push、merge 或 deploy。

### 依專案慣例組合開發工作流<a id="標準五步開發工作流"></a>

依任務、風險與已有證據選用以下部分，重用仍適用的充分結果。消費專案的
**Project Convention** 擁有分支、測試指令、OpenSpec 採用、changelog、CI 與
交付步驟。直接呼叫 Method 時交出方法證據後停止；Public Workflow 擁有使用者
要求的結果。名詞與邊界見 [ADR 0028](./adr/0028-public-workflow-method-and-project-convention.md)。

#### 步驟一：確認環境與安裝狀態

- **操作**：
  - 安裝、啟用或設定不明時，使用 `/dhpk:flow-guide help`（Codex: `$flow-guide help`）查閱可用入口。
  - 需要檢查模組設定時，在支援的 Host 使用 `/dhpk:harness-setup --show`；一般工作重用已確認的環境。
- **完成標準**：確認環境 active modules 與當前專案需求相符，無需額外調整配置。

#### 步驟二：任務諮詢、探索與路由

- **操作**：
  - **流程諮詢**：owner 不明時，向可選的 guide 提問：
    ```text
    /dhpk:flow-guide route 釐清登入流程
    /dhpk:flow-guide route --go 釐清登入流程
    ```
    加上 `--go` 旗標（如 `/dhpk:flow-guide route --go <task>`）可對 `implicit-eligible` 目標自動觸發一次有界交接；若目標為 `explicit-only` 則僅顯示建議語法，不自動執行。`實作密碼重設郵件通知` 不在高精確率 route table 裡（`NO_MATCH`）。沒有命中的查詢維持 deliberate classification。`--go` 不會為 miss 建立 handoff。
  - **程式碼探索與根因排查**：面對陌生模組、歷史變更或 Bug 時，`code-trace` 維持唯讀；`failure-diagnose` 只會寫暫存 harness、回報前移除的標記插樁，以及一個不 commit 的失敗測試：
    ```text
    /dhpk:code-trace --mode explore <模組或類別名稱>       # 探索符號、呼叫鏈與架構
    /dhpk:code-trace --mode history <函式或檔案>          # 比對 Git 演進與破壞性原因
    /dhpk:failure-diagnose <錯誤訊息或異常現象>            # 以 Reproduction Check 確認失敗原因
    ```
- **完成標準**：產出明確的責任歸屬與任務邊界，或確定一項由 Reproduction Check 支持的根因；不在此步驟修改或 commit 正式程式碼。

#### 步驟三：規格確認後實作與 TDD

- **操作**：
  - 當任務範圍與驗收條件清楚後，呼叫 native task entry：
    ```text
    /dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id>
    ```
  - **測試驅動開發（TDD）**：行為變更由目前 Host 與 Model 套用 `tdd-workflow`，推進 RED → GREEN → REFACTOR。純文字指引以語意審查及適用的 metadata／reference 檢查驗證。
- **實作決策與調度規範（Co-located Rules）**：
  - **決策前置狀態**：開始實作前必須具備明確狀態標記：`CLEAR`、`REASONER_REQUIRED`、`HUMAN_REQUIRED` 或 `BLOCKED`。若涉及領域邊界應先諮詢 `architect`；仍有不確定性時取得唯讀 Reasoner 結果後才允許 Writer 介入。
  - **OpenSpec 生命週期**：Project Convention 或已確認任務採用 OpenSpec 時，使用它的外部 authoring workflow；歸檔前解決適用的 task、驗證與審查義務。已有充分的確認規格可直接實作；跨 session 本身不要求新增 artifacts。
  - **Planner 諮詢範疇**：支援的 caller 請求 planner consult 時，從 brief 選擇 `auto`、`bounded`（最多 4 次直接讀取，無子代理）或 `discovery`（最多 12 次讀取、2 個唯讀子代理）。Flow Drive 沒有 planner option。
  - **Worker 調度邊界**：`orchestration_dispatch=on`（預設）時，依 [Implementation dispatch](../rules/execution-policy.md#implementation-dispatch) 選擇 inline 或支援的 delegated route；檔案數量單獨不能決定。Flow Drive 沒有 worker selector。
  - **Codex CLI 整合**：Flow Drive 使用目前 Host 與 Model。共用 Codex CLI role 與獨立 second opinion 僅透過支援該能力的 owner 使用。缺少執行檔時回報可選後端不可用，不繞過安全檢查。
- **完成標準**：已接受的 scope 有仍適用的驗證；未滿足的義務與跳過檢查均明確保留。

#### 步驟四：變更審查與品質門禁

- **操作**：
  - **待審變更審查**：對修改中的檔案做唯讀審查，委派給 `code-reviewer`；該 agent 不存在時回報 `UNAVAILABLE`，不以其他方式替代：
    ```text
    /dhpk:change-verdict pending                              # 審查當前所有修改中檔案
    /dhpk:change-verdict pending --files="app/Models/User.php" # 審查指定檔案清單
    ```
  - **獨立品質裁決**：以唯讀方式評審代碼規範、安全漏洞、測試覆蓋或變更風險：
    ```text
    /dhpk:change-verdict --mode code                  # 經由 diff-review 的 code verdict：獨立的 Standards 與 Spec 兩軸
    /dhpk:change-verdict --mode security              # OWASP 與敏感資料審計
    /dhpk:change-verdict --mode tests --ac-trace      # 驗收條件與測試對齊
    /dhpk:change-verdict --mode risk                  # 變更爆炸半徑與破壞性風險
    ```
  - **提交前驗證管線**：
    ```text
    /dhpk:precommit --fast --dry-run                  # 預覽選定的指令
    /dhpk:precommit --fast                            # 略過 build；選定測試仍可能是全套
    /dhpk:precommit                                   # 完整管線（lint:fix -> build -> test:unit）
    /dhpk:repo-verify                                      # 專案跨層完整驗證（含整合與 E2E）
    ```
    依專案與變更範圍選擇必要檢查。會改檔的檢查影響驗證或審查證據時，套用 kernel 的
    [Evidence snapshots](../rules/execution-policy-kernel.md#evidence-snapshots) 規則。
- **門禁與交付順序**：
  - Review 發現之 CRITICAL 問題必須在交付前修復。
  - 依消費專案的 Project Convention 執行適用的 archive／sync、changelog、目標分支、CI 與 merge 步驟；每項 Git 或外部修改均保留呼叫者授權邊界。
  - 交接紀錄必須誠實標註 `PASS`、`FAIL`、`BLOCKED`、`NOT_RUN` 或 `UNAVAILABLE`，不得將未執行標記為通過。
- **完成標準**：沒有未解決的 CRITICAL finding；必要審查與驗證結果都有仍適用的證據。只有專案或任務要求時，才必須執行具名管線。

#### 步驟五：分組提交、PR 與上線

- **操作**：
  - **智慧分組提交**：已授權 commit 工作時，按凝聚度（Cohesion）分組，產生符合專案風格的訊息與 Git 指令：
    ```text
    /dhpk:git-smart-commit
    /dhpk:git-smart-commit --scope resources/assets/js --type refactor
    ```
  - **建立 Pull Request**：自動提取 Ticket 編號並組裝 PR 摘要：
    ```text
    /dhpk:create-pr                                   # 乾跑預覽（--dry-run 預設）
    /dhpk:create-pr --execute                         # 使用專案指引指定的目標分支
    ```
  - **發布與部署清單**：只在另行要求 release 或部署結果時使用：
    ```text
    /dhpk:release-creator                              # 升版、更新 Changelog 與 Tag
    deploy-list --tag="[RELEASE-1.0.0]" --description="上線摘要" --lang=zh-TW
    ```
- **完成標準**：依 Project Convention 產出要求的交接結果，並交代必要檢查。Commit、PR、merge、release 與 deployment 保持分開的狀態。

### 獨立協助工作流

除上述主工作流外，特定情境可直接調用獨立代理人：
- **E2E 測試流程**：`/dhpk:flow-guide route write E2E tests`，交由 `e2e-runner` 負責，僅撰寫 spec、helper、fixture 與 artifact；若遭遇 application failure 則回傳修復規格交由 Worker 處理。
- **文件同步更新**：架構異動時由 `doc-updater` 依證據同步 codemap 與使用文件。
- **OpenSpec 長任務狀態接續**：使用 `/dhpk:opsx-apply-resume [<change-id>]`，在 Token 耗盡前快照現場，並在新 Session 中接續推進。<a id="6-unattended-openspec-session-large-uncertainty-on-ramp"></a>

---

### 核心工作流技能參數詳解與範例

以下說明依專案慣例組合工作流時，各核心能力的參數、預設值、限制與範例：

#### 1. flow-guide（工作流諮詢、路由與政策導引）

- **定位**：唯讀的工作流程顧問與路由中心。負責導航、策略查詢、狀態檢查與有界交接。不具備修改代碼或執行 explicit-only 命令的權限。
- **呼叫語法**：`/dhpk:flow-guide <action> [--go] [--host <host>] [<query>]`（Codex: `$flow-guide <action> [--go] [--host <host>] [<query>]`）
- **參數說明**：

  | 參數 | 類型 / 選項 | 必填 | 說明 |
  |---|---|---|---|
  | `<action>` | `help` \| `route` \| `rules` \| `next` \| `close` | 是 | 欲執行的單一動作（五選一）。 |
  | `help` | 子指令 | — | 查詢技能目錄；若附加技能名稱（如 `help flow-drive`）則顯示單一技能用法卡片。 |
  | `route` | 子指令 | — | 依據自然語言需求匹配最佳技能或工作流。 |
  | `rules` | 子指令 | — | 查詢當前階段的政策指引、Pre-plan 清單或交付標準。 |
  | `next` | 子指令 | — | 根據當前工作目錄、Git 分支與狀態，建議下一步行動。 |
  | `close` | 子指令 | — | 收尾門禁檢查：核對改動檔案、測試證據、Review 狀態與風險。 |
  | `[--go]` | 布林旗標 | 否 | 僅在 `route` 動作生效。若目標為可隱式執行（implicit-eligible），自動進行一次有界交接；若為 explicit-only 目標則僅提示語法。 |
  | `[--host <host>]` | 字串 | 否 | 僅在 `next` 動作生效。選擇呼叫格式與 handoff 的 Host；Codex 傳入 `codex-cli`。 |
  | `[query]` | 字串 | 否 | 欲諮詢的任務描述、錯誤現象、或特定技能名稱。 |

- **實戰範例**：
  ```text
  # 查詢特定技能的參數說明卡片
  /dhpk:flow-guide help flow-drive

  # 諮詢新任務的最佳流程（純建議，不執行下游）
  /dhpk:flow-guide route 釐清登入流程

  # 諮詢並交接一個 implicit-eligible target
  /dhpk:flow-guide route --go 釐清登入流程

  # 查詢當前工作階段的建議下一步
  /dhpk:flow-guide next

  # 以 Codex Host 的格式輸出建議的下一步
  $flow-guide next --host codex-cli

  # 在準備提交或結案前進行全面門禁審核
  /dhpk:flow-guide close
  ```

#### 2. flow-drive（原生任務實作）

- **定位**：使用目前的 Host 與 Model 完成一項有界且已授權的任務，回報實際觀察到的驗證證據或明確阻礙。
- **呼叫語法**：`/dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id> [--help]`（Codex：`$flow-drive ...`）
- 此入口為 explicit-only，不提供 worker、reasoner、provider、planning 或 architect 選擇旗標。`--help` 只顯示使用與遷移說明，不變更專案。

| 參數 | 類型 / 選項 | 預設值 | 說明 |
|---|---|---|---|
| `<task-text\|task-file\|confirmed-spec-or-change-id>` | 字串 | 必填 | 一項有界任務、task-file 路徑或已確認的規格／OpenSpec Change ID。 |
| `--help` | 布林旗標 | 關閉 | 顯示 task-only 入口與遷移參考。 |

```text
# 使用目前 Host 與 Model 完成並驗證一項任務
/dhpk:flow-drive "修正收據總額並確認與收據明細一致。"

# 查看目前使用方式與遷移說明
/dhpk:flow-drive --help
```

在 task 內，Flow Drive 會依工作類型把工作派給 Host 提供的對應 role：廣泛搜尋給
`Explore`，多檔根因推理給 `deep-reasoner`，seam 選擇、活體測試環境或獨立 RED owner
給 `tdd-guide`（預設完成 RED 後交 fix-spec 進行 GREEN），依已定規格的實作給
`fast-worker`，最終 diff 審查給 `diff-review`，文件審查給 `doc-reviewer`，live 驗證給
`smoke-tester` 或 `qa-executor`。缺少 role 時由本身內聯完成，並在報告中標為 `inline`。
程式碼變更依四階段管線進行：先寫測試（`tdd-workflow`；seam／RED 需要獨立 owner 時派
`tdd-guide`，再交 `fast-worker`）、簡化（`code-simplify`）、審查（`diff-review`），
最後修正並重跑測試；只改文件或只改設定的 task 略過前兩階段。dispatch 是自動的，不是
使用者可見的 selector。

已確認的規格若拆成兩張以上工單（GitHub issue、本地 Markdown 工單，或 OpenSpec
`tasks.md` 的編號章節），一次呼叫會依相依順序完成全部工單；在 task 文字中指定部分
工單時，只完成指定的工單。第一次編輯前會列出順序，以及所有 commit、push、pull
request、merge 與關閉工單的動作，並只確認一次。

舊 worker、reasoner、cross-provider、planner、architect、backend 與程式化
runner 介面均已退役。舊介面的處置與保留這些功能的固定版本，請見
[Flow Drive 遷移指南](../skills/flow-drive/references/migration.md)。

#### 3. code-trace（程式碼追蹤、歷史與工具選取）

- **定位**：唯讀的代碼探索工具。追查呼叫鏈、回溯 Git 變更，或挑選最佳代碼導航工具。
- **呼叫語法**：`/dhpk:code-trace [--mode <mode>] [options] <target>`
- **參數說明**：

  | 參數 | 類型 / 選項 | 預設值 | 說明 |
  |---|---|---|---|
  | `--mode <mode>` | `explore` \| `history` \| `select-tool` | 自動推斷 | 追蹤模式。`explore`（探索符號/流程）、`history`（Git 演進）、`select-tool`（工具挑選）。 |
  | `--depth <depth>` | `brief` \| `normal` \| `deep` | `normal` | 僅限 `explore` 模式：報告詳盡程度。 |
  | `--dual` | 布林旗標 | 關閉 | 僅限 `explore` 模式：派發兩個完全隔離的獨立探索視角，最後交叉比對共識與分歧。 |
  | `--explain` | 布林旗標 | 關閉 | 僅限 `explore` 模式：針對探索目標輸出逐步的白話解釋與資料流說明。 |
  | `<target>` | 字串 | （必填） | 符號名稱、類別、檔案路徑、錯誤訊息或異常現象描述。 |

- **實戰範例**：
  ```text
  # 深度探索認證流程架構
  /dhpk:code-trace --mode explore --depth deep "App\Services\AuthManager"

  # 雙視角獨立探索複雜的訂單狀態機
  /dhpk:code-trace --mode explore --dual "OrderStateMachine"

  # 排查具體 Bug 根因與重現條件
  /dhpk:failure-diagnose "OAuth2 redirect loop on Safari"

  # 調查特定函式近期變更歷史與破壞性原因
  /dhpk:code-trace --mode history "UserController::updateProfile"

  # 查詢當前操作的最佳導航工具路徑（cx vs gitnexus vs grep）
  /dhpk:code-trace --mode select-tool "Find all callers of PaymentGateway::charge"
  ```

#### 4. change-verdict（變更審查與多維度品質裁決）

- **定位**：唯讀的品質審查技能，從代碼標準、安全、測試覆蓋、文件一致性與變更風險等多個面向輸出獨立裁決（`READY`、`BLOCKED` 或 `INCONCLUSIVE`）。
- **呼叫語法**：`/dhpk:change-verdict --mode <mode> [options] [scope]`
- **參數說明**：

  | 參數 | 類型 / 選項 | 預設值 | 說明 |
  |---|---|---|---|
  | `--mode <mode>` | `code` \| `pr` \| `security` \| `tests` \| `docs` \| `risk` | （必填） | 審查維度。`code`（委派給 `diff-review`，原樣回傳其 Standards 與 Spec 兩軸報告；`diff-review` 缺少時為 `UNAVAILABLE`）、`pr`（PR 衛生度）、`security`（OWASP 安全）、`tests`（測試覆蓋）、`docs`（文件一致）、`risk`（變更爆炸半徑）。 |
  | `--ac-trace` | 布林旗標 | 關閉 | 僅用於 `tests` 模式。將驗收條件逐條追蹤對應到具體測試案例與運行結果。 |
  | `--coverage` | 布林旗標 | 關閉 | 僅用於 `tests` 模式。在審查中納入 coverage 證據。 |
  | `--second-opinion=codex-exec` | 字串 | 無 | 請求外部獨立的 Codex CLI 執行盲審第二意見，並將其結果隔離呈現。 |
  | `[scope]` | Git commit / branch / 檔案列表 | 當前未提交變更 | 審查範圍（例如 `HEAD~1..HEAD`、`main..feature` 或 `app/Models/`）。 |

- **實戰範例**：
  ```text
  # 審查當前所有未提交代碼修改是否符合標準
  /dhpk:change-verdict --mode code

  # 對特定分支差異進行 OWASP 安全漏洞審計
  /dhpk:change-verdict --mode security origin/main..HEAD

  # 驗收條件逐條對齊測試覆蓋率
  /dhpk:change-verdict --mode tests --ac-trace

  # 評估當前修改的破壞性變更風險與爆炸半徑
  /dhpk:change-verdict --mode risk

  # 審查文件與實作的一致性
  /dhpk:change-verdict --mode docs docs/basic-operations.md
  ```

#### 5. change-verdict pending（待審變更審查）

- **定位**：以唯讀方式審查當前工作目錄變更，委派給 `code-reviewer` 並轉述其報告；`code-reviewer` 不可用時回報 `UNAVAILABLE`，不以其他 agent 或自我審查替代。
- **呼叫語法**：`/dhpk:change-verdict pending [--files=<rel-paths>]`
- **參數說明**：

  | 參數 | 類型 | 預設值 | 說明 |
  |---|---|---|---|
  | `--files=<rel-paths>` | 逗號分隔字串 | `git diff HEAD --name-only` | 限定審查的相對檔案路徑清單。省略時自動審查所有修改中檔案。 |

- **實戰範例**：
  ```text
  # 審查所有當前修改中（Staged + Unstaged）的檔案
  /dhpk:change-verdict pending

  # 僅針對特定受影響檔案派發審查
  /dhpk:change-verdict pending --files="app/Models/User.php,routes/api.php"
  ```

#### 6. tdd-workflow（測試驅動開發工作流）

- **定位**：引導嚴格遵循 RED → GREEN → REFACTOR 的行為驅動開發流程，拒絕無效的套套邏輯測試（Tautological Tests）。
- **呼叫語法**：`/dhpk:tdd-workflow [test-generation] <task>`（Codex：`$tdd-workflow [test-generation] <task>`）
- **參數說明**：

  | 參數 | 類型 / 選項 | 必填 | 說明 |
  |---|---|---|---|
  | `[test-generation]` | 選用關鍵字 | 否 | 針對指定的生產接縫產生最小、以可觀察行為為核心的失敗測試骨架；除非另行要求實作，否則不改動生產代碼。省略時走預設的標準 TDD 流程：失敗測試（RED）→ 最小通過代碼（GREEN）→ 重構（REFACTOR）。 |
  | `<task>` | 字串 | 是 | 行為驅動的開發任務；`test-generation` 時則為生產接縫或檔案。 |

  Worker handback（依呼叫端已確認的接縫與驗證指令執行有界 GREEN 或測試骨架工作）由派發的呼叫端選擇，不是參數。

- **實戰範例**：
  ```text
  # 以標準 TDD 流程實作新行為（預設）
  /dhpk:tdd-workflow 使用者輸入錯誤密碼三次後鎖定帳號 15 分鐘

  # 針對現有 API Controller 產生可觀察行為的測試骨架
  /dhpk:tdd-workflow test-generation app/Http/Controllers/Api/OrderController.php
  ```

#### 7. precommit（提交前品質驗證管線）

- **定位**：封裝確定性的提交前品質檢查管線，自動依專案生態系執行 Lint 修復、編譯建置與單元測試。
- **呼叫語法**：`/dhpk:precommit [--fast] [--dry-run]`
- **參數說明**：

  | 參數 | 類型 | 說明 |
  |---|---|---|
  | `--fast` | 布林旗標 | 略過 build；設定的測試指令或 package script fallback 仍可能選到全套測試。省略時執行完整階段（`lint:fix -> build -> test:unit`）。 |
  | `--dry-run` | 布林旗標 | 預覽選定階段、指令與工作目錄，不執行檢查或寫入 cache／log；計畫不提供驗證結果。 |

- **實戰範例**：
  ```text
  # 執行日常快速提交前檢查
  /dhpk:precommit --fast

  # 執行完整嚴格驗證管線
  /dhpk:precommit
  ```

#### 8. repo-verify / /dhpk:repo-verify（專案完整驗證）

- **定位**：唯讀執行專案各層級的完整驗證（Lint、型別、單元測試、整合測試、E2E）。
- **呼叫語法**：`/dhpk:repo-verify [<mode>] [--integration=<path>] [--e2e=<path>]`（Codex: `$repo-verify ...`）
- **參數說明**：

  | 參數 | 類型 / 選項 | 預設值 | 說明 |
  |---|---|---|---|
  | `<mode>` | `fast` \| `full` | `full` | 驗證模式。`fast`（Lint + 單元測試）；`full`（Lint + Typecheck + Unit + Integration + E2E）。 |
  | `--integration=<path>` | 字串 | 無 | 指定自訂的整合測試路徑。 |
  | `--e2e=<path>` | 字串 | 無 | 指定自訂的端到端（E2E）測試路徑。 |

- **實戰範例**：
  ```text
  # 執行全庫完整驗證
  /dhpk:repo-verify

  # 僅執行快速驗證
  /dhpk:repo-verify fast

  # 執行完整驗證並指定自訂測試目錄
  /dhpk:repo-verify full --integration=tests/Integration --e2e=tests/E2E
  ```

#### 9. git-smart-commit（智慧分組原子提交）

- **定位**：分析未提交檔案，按凝聚度（Cohesion）智慧分組，依 Conventional Commits 風格生成 Commit 訊息，輸出可複製執行的 Git 指令。
- **呼叫語法**：`/dhpk:git-smart-commit [--scope <path>] [--type <type>] [--ai-co-author]`
- **參數說明**：

  | 參數 | 類型 | 說明 |
  |---|---|---|
  | `--scope <path>` | 路徑字串 | 限定只提交特定路徑下的修改。 |
  | `--type <type>` | 字串 | 強制指定提交類型（如 `feat`、`fix`、`refactor`、`docs`、`test`、`chore`）。 |
  | `--ai-co-author` | 布林旗標 | 在 Commit 訊息末端附上 AI 協作者 Trailer（`Co-authored-by`）。 |

- **實戰範例**：
  ```text
  # 智慧分析所有變更並分組提交
  /dhpk:git-smart-commit

  # 僅提交前端相關目錄，並強制標註為 refactor
  /dhpk:git-smart-commit --scope resources/assets/js --type refactor

  # 提交並加入 AI 協作者標記
  /dhpk:git-smart-commit --ai-co-author
  ```

#### 10. create-pr（建立 Pull Request）

- **定位**：自動從當前分支與 Commit 歷程提取 Ticket 編號，生成符合專案風格的 PR 標題與說明本文。
- **呼叫語法**：`/dhpk:create-pr [--head=<branch>] [--base=<branch>] [--title=<text>] [--execute] [--dry-run]`
- **參數說明**：

  | 參數 | 類型 | 預設值 | 說明 |
  |---|---|---|---|
  | `--dry-run` | 布林旗標 | 啟用 | 僅輸出建議的 `gh pr create` 指令預覽，不執行修改。 |
  | `--execute` | 布林旗標 | 關閉 | 實際執行 `gh pr create` 並回傳建立成功的 PR 網址。 |
  | `--head=<branch>` | 字串 | 當前分支 | 來源分支。 |
  | `--base=<branch>` | 字串 | 專案 target；否則 `main` | 明確指定 base 優先於專案指引提供的目標。 |
  | `--title=<text>` | 字串 | 自動產生 | 自訂 PR 標題（覆寫自動產生的 Ticket 格式標題）。 |

- **實戰範例**：
  ```text
  # 預覽 PR 標題與內文（乾跑模式）
  /dhpk:create-pr

  # 正式建立 PR，使用專案指引提供的目標
  /dhpk:create-pr --execute

  # 指定目標分支並自訂標題
  /dhpk:create-pr --base=main --title="feat: [PROJ-890] 重構訂單支付處理管線" --execute
  ```

#### 11. deploy-list（跨技術棧部署清單產生器）

- **定位**：從 Git 歷史中萃取發布清單，過濾測試與 CI 檔案，依技術棧 Preset（Yii、Laravel、Node、Python 等）分群輸出確定性的上線檔案檢查清單。
- **呼叫語法**：`deploy-list --tag <[TAG]> --description "<text>" [options]`
- **參數說明**：

  | 參數 | 類型 | 必填 | 說明 |
  |---|---|---|---|
  | `--tag <[TAG]>` | 字串 | 是 | 發布標籤元資料（格式必須為中括號，如 `[PROD-20261006]`）。 |
  | `--description "<text>"` | 字串 | 是 | 發布簡要說明。 |
  | `--deploy-commits <shas>` | 逗號分隔字串 | 否 | 指定 Commit SHA 清單，將其 Diff 作為主要部署群組。 |
  | `--anchor "<string>"` | 字串 | 否 | 以程式碼內的標記字串搜尋異動檔案（與 `--deploy-commits` 及 `--auto-detect-tag` 互斥）。 |
  | `--base <ref>` / `--head <ref>` | Git ref | 否 | 比對的 Git 範圍（預設 `main..HEAD`）。 |
  | `--preset <preset>` | 字串 | 否 | 指定技術棧規則（`php-yii`、`laravel`、`node`、`python`、`generic`）。 |
  | `--lang <zh-TW\|en>` | 字串 | 否 | 輸出語言（預設 `en`）。 |
  | `--auto-detect-tag` | 布林旗標 | 否 | 在 Commit 訊息中自動搜尋標籤並填入 `--deploy-commits`。 |

- **實戰範例**：
  ```text
  # 產生常規上線清單（以當前分支比對 main）
  deploy-list --tag="[RELEASE-1.4.0]" --description="會員中心資料改版" --lang=zh-TW

  # 指定特定上線 Commits
  deploy-list --tag="[HOTFIX-20261006]" --description="修正結帳計算浮點數精度" --deploy-commits="a1b2c3d,e4f5a6b" --lang=zh-TW
  ```

#### 12. opsx-apply-resume（長任務跨 Context 狀態保存與接續）

- **定位**：在長時間大型 OpenSpec 任務接近 Token 上限時保存現場快照，或在開啟新 Session 後恢復執行進度與門禁證據。
- **呼叫語法**：`/dhpk:opsx-apply-resume [save|resume] [<change-id>]`
- **參數說明**：

  | 參數 | 類型 | 說明 |
  |---|---|---|
  | `save` \| `resume` | 選用關鍵字 | 指明任務：`save` 保存目前 apply 進度快照；`resume` 還原。只給 change ID 時，skill 會自行偵測階段。 |
  | `<change-id>` | 字串（可選） | 目標 OpenSpec Change ID；handoff 檔位於 `.scratch/<change-id>/apply-resume.md`。省略時，Resume 會選取 `.scratch/` 下唯一處於 saved 或 consuming 狀態的 handoff；若不存在，則檢查兩個舊版 handoff 檔，否則詢問。 |

- **實戰範例**：
  ```text
  # 在當前 Session 上下文耗盡前執行儲存
  /dhpk:opsx-apply-resume save change-refactor-auth-v2

  # 在新 Session 中接續唯一已保存的 handoff
  /dhpk:opsx-apply-resume resume

  # 接續指定的 Change
  /dhpk:opsx-apply-resume resume change-refactor-auth-v2
  ```

#### 13. diff-review（Commit 範圍的 Standards 與 Spec 審查）

- **定位**：對某個 commit、branch 或 merge-base 之後的變更做獨立、唯讀的審查。每個 Review Axis 各給一項裁決：Standards（經由 `code-reviewer`）與 Spec，且發現項目保留在各自的 axis。`change-verdict --mode code` 會包裝此 skill。
- **呼叫語法**：`/dhpk:diff-review <fixed-point> [spec locator]`
- **參數說明**：

  | 參數 | 類型 | 必填 | 說明 |
  |---|---|---|---|
  | `<fixed-point>` | 字串 | 是 | 審查起點的 commit、branch 或 merge-base；缺少時 skill 會詢問。 |
  | `[spec locator]` | 字串 | 否 | Spec axis 取得規格的位置（例如 tracker issue）。沒有規格時 Spec axis 回報 `NOT_RUN`。 |

- **實戰範例**：
  ```text
  # 對照目標分支審查目前分支
  /dhpk:diff-review origin/develop
  ```

#### 14. lesson-learn（Session log 回顧）

- **定位**：僅限明確呼叫、針對 Claude Code 與 Codex session log（日期視窗或單一／當前 session）、repo guardrail 與 `Repeat-mistake rules` 的回顧。找出你必須糾正、重複說明或提醒 agent 的事項，並依四階 **Enforcement Ladder** 提出附證據與反證條件的環境改進建議。不審查 diff、不診斷單一失敗，也不套用修正。
- **呼叫語法**：`/dhpk:lesson-learn [--since=<YYYY-MM-DD> --until=<YYYY-MM-DD> [--project=<dir>]] | [--session=<id|current>] [--write]`
- **參數說明**：

  | 參數 | 類型 | 必填 | 說明 |
  |---|---|---|---|
  | `--since=<YYYY-MM-DD>` | 日期 | 否 | session 視窗的第一天（與 `--until` 成對使用）。 |
  | `--until=<YYYY-MM-DD>` | 日期 | 否 | session 視窗的最後一天（含，與 `--since` 成對使用）。 |
  | `--project=<dir>` | 字串 | 否 | 限定視窗模式為單一 session 專案目錄。 |
  | `--session=<id\|current>` | 字串 | 否 | 檢視單一歷史 session ID 或 `current`（無參數時的預設模式）。 |
  | `--write` | 布林 | 否 | 在單次模式寫入報告檔案並列出待核准 issue。 |

- **實戰範例**：
  ```text
  /dhpk:lesson-learn
  /dhpk:lesson-learn --since=2026-11-01 --until=2026-11-30
  ```

## 同步 Codex CLI 內容

此 project sync 是 ADR-0045 將退役的舊途徑。新安裝請使用 [native 途徑](#native-routes)。

同時使用 Claude Code 與 Codex CLI 的 project：

已安裝的 Claude plugin 不含 `codex/`；請從 repository checkout 執行 installer。
普通 terminal 請使用 [更新／移除](#更新移除) 中的 persistent-checkout 形式。

```bash
# From any project root and a persistent local dhpk checkout:
DHPK_ROOT=/absolute/path/to/dhpk
bash "$DHPK_ROOT/scripts/hooks/install-codex-skills.sh"
```

必須明確設定 `DHPK_ROOT`；不要把 ephemeral marketplace-cache path 複製到 project command。

此 script 是支援的 Codex distribution path，預設採 hybrid，另有整體實體化 fallback：

- **`--copy`（portable supported fallback）**：將 `.codex/` managed entry 全部實體化。project 可能搬移、
  archive 或離開 plugin source tree 時建議使用；copy 不依賴 plugin checkout 持續存在。
- **Hybrid（預設，source-checkout dependent）**：skill 與 supporting asset 連回 plugin
  source，但 agent TOML 一律為實體檔。linked entry 重新 sync 快且會跟隨 source checkout，
  但 plugin root/cache 被搬移、
  清理或刪除就會斷。Marketplace cache 只要仍存在就可用；`--update` 可採用新的 owned plugin
  root。若 source lifetime 不保證，請使用 `--copy`。[Issue #88](https://github.com/hmj1026/dhpk/issues/88)
  曾由 source lifetime 斷裂造成。

兩種 mode 都會在 `.codex/.dhpk-installed.json` 記錄 version、source-fingerprint、per-entry
mode 與 schema-v3 managed-entry provenance；skill entry 也包含 stable inventory id 與目前 public `dhpk-*` name。
Plugin 更新後以 `--update` 重新執行。Unowned collision 會保留；`--migrate` 只重新命名
receipt-owned、未修改的 legacy destination；edited、third-party、retargeted、malformed 或
ambiguous path 仍會報告 conflict。`--uninstall` 只移除未修改且 receipt-owned 的 entry。
Codex tree 是 canonical Claude package 的 curated subset，不是第二份完整 inventory。
`codex/agents/` 有 20 個 direct role：4 個手動維護 generic role 與由 `scripts/gen-codex-agents.js` 從 canonical Claude agent
產生的 16 個 role。雙 harness 模型請看 `codex/guidance.md` 與 `codex/README.md`。

Generated role 可能依賴共用的 prompt-defense、trap-sheet、artifact-contract
或 execution-policy。這些 support file 由 `manifests/distribution-inventory.json` 的
`supporting_assets` section mapping，複製到 `.codex/dhpk/`，並用同一份 schema-v3 receipt 追蹤。
Runtime projection validator 會拒絕 unreachable reference 或 Claude plugin-root path。

### Codex Plugin Marketplace

Codex 從 `dist/plugin/` 的 Portable Core Public Plugin 安裝。Directory
submission 在 checkout 外建置，repository 不再追蹤 native package。這條 route
不得與 project-local `.codex/` projection 併用。[native 途徑](#native-routes)列出簡短形式。

```bash
codex plugin marketplace add hmj1026/dhpk   # or a local path during development
codex plugin add dhpk@dhpk
codex plugin list --marketplace dhpk
```

上述是取決於 CLI 支援的 repository command；官方 Codex 文件不是這條
dhpk-specific install route 的證明。

生命週期指令（marketplace upgrade 適用於已設定的 Git marketplace；local-path development
marketplace 請先 refresh 或重新加入 local source，再重新安裝）：

```bash
codex plugin marketplace upgrade dhpk
codex plugin remove dhpk@dhpk
codex plugin add dhpk@dhpk        # reinstall from the refreshed snapshot

# Full teardown:
codex plugin remove dhpk@dhpk
codex plugin marketplace remove dhpk
```

`codex plugin list` 只代表管理證據，不代表安裝 cache 內的檔案可運作。Production
不要在同一個 host 上同時啟用 marketplace plugin 與 `install-codex-skills.sh` project sync。

若 native plugin 已啟用而要採用 project-local sync，請手動執行
`codex plugin remove dhpk@dhpk`，再啟動新的 Codex session。Installer 會在
install、update、migrate 與 plan 前查詢 `codex plugin list --json --marketplace dhpk`：若明確回報
native plugin 已 enabled，會在寫入前阻擋，`--force` 不能繞過；`--uninstall` 仍可用。
若 query 缺少或不受支援，結果回報 `providerCheck: UNAVAILABLE`，sync 可繼續；installer
不會自動移除 global plugin。不要刪除整個 `.codex/` 目錄。

## 遷移現有專案

如果 project 已有自己的 `.claude/` harness，以下是 legacy hook 相容性遷移計畫；
新的 review 工作使用上方所述的建議性 reviewer trigger table：

1. **Phase A — baseline**：先保存安裝前 hook output 與測試結果。
2. **Phase B — install (parallel)**：設定 `userConfig.review_agents` 指向既有 agent 後安裝 plugin，兩組 hook 並行。
3. **Phase C — discovery**：確認 `/agents` 與 `/plugin details dhpk@dhpk` 顯示預期元件。
4. **Phase D — hook parity**：比較 plugin-side safety hook 與 project-side hook，記錄預期差異；不要新增 legacy sentinel route。
5. **Phase E — cutover**：透過 `.claude/settings.local.json`（`"hooks": {}`）停用 project hook，執行 regression test。
6. **Phase F — cleanup**：刪除 plugin 已提供的 project file，保留 project-specific override。

每個 phase 都有 rollback gate。刪除任何檔案前先建立 `pre-dhpk-migration` tag。

## 開發

若要直接迭代 plugin source（不走 install/reinstall loop），對 working tree 啟動 Claude Code：

```bash
git clone https://github.com/hmj1026/dhpk ~/projects/dhpk
claude --plugin-dir ~/projects/dhpk
```

修改 plugin file 後，hooks、MCP、LSP 可用 `/reload-plugins` 套用；monitor 與 skill listing
則需要重啟 session。

Marketplace install path（`claude plugin install`）會將 plugin 複製到
`~/.claude/plugins/cache/`；source repository 的修改要等到
`claude plugin update -y dhpk@dhpk` 才會反映（project scope 安裝則使用加上
`--scope project` 的對應指令）。

### npm script 快速指令

Root `package.json` 為 private、零 dependency，提供兩類指令。

**套件安裝者（`bin`）**：可透過 `npx` 或全域安裝後使用。僅透過 marketplace 安裝時 `dhpk-install` 不在 `PATH` 上，見 [Marketplace 安裝後的 `dhpk-install` 與 `PATH`](./platform-installation.zh-TW.md#dhpk-install-on-path)：

| 指令 | 用途 |
|------|------|
| `dhpk-install <claude\|cursor\|codex-sync\|agy-plugin> <plan\|status\|verify>` | 規劃、查詢或驗證安裝面 |
| `dhpk harness ...` | Harness facade |
| `dhpk distribution <surface> <generate\|preview\|validate\|verify>` | 分發套件操作 |

**開發者（clone 後在 repo 內 `npm run`）**：

| 分類 | 指令 | 執行內容 |
|------|------|----------|
| 安裝 | `npm run setup` | 互動式安裝（`scripts/install.sh`） |
| | `npm run setup:dry-run` | 非互動式安裝 dry run |
| | `npm run setup:status` | `dhpk-install claude status --scope user` |
| | `npm run dhpk-install -- <surface> <action>` | `scripts/dhpk-install.js` |
| 測試 | `npm test` | 完整測試（`tests/run-all.js`） |
| | `npm run test:hooks` | Hook 測試 |
| | `npm run test:one -- tests/<name>.test.js` | 單一測試檔 |
| 驗證 | `npm run validate` | 所有 CI validator（`validate:*`） |
| | `npm run check:generated` | 產生的 manifest、marketplace、skill resource、package drift 檢查 |
| | `npm run check:portability` | 可攜性檢查 |
| | `npm run catalog:check` | `catalog.js --check all` |
| | `npm run ci` | `validate` + `check:generated` + `catalog:check` + `test` |
| 產生（會寫檔） | `npm run gen:all` | 先 `catalog:write`，再 `gen:manifest`、`gen:marketplace`、`gen:codex-agents` |

注意事項：
- `catalog:write` 必須先於其他 generator；`gen:all` 已維持此順序。
- 未定義任何 npm lifecycle script（`install`、`postinstall`、`prepare` 等），安裝套件不會執行開發者腳本。
- 發版腳本與 `gen-distribution-inventory.js --write` 刻意不提供，請手動執行。
- `package.json` 的版本納入 release version lockstep。
