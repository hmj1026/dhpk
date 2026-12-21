# dhpk 技能與 Slash Command 快速速查

> **語言**：[English](./skill-command-cheat-sheet.md) · **繁體中文**
>
> 安裝與支援狀態：[平台安裝 SSOT](./platform-installation.zh-TW.md)

這是一頁式入口圖，不是技能 procedure 的複本。完整的 canonical package 清單
請看 [`skills/INDEX.md`](../skills/INDEX.md)；Codex 的參數與可用性請看
[`Codex 技能參數發現`](./codex-skill-usage.zh-TW.md)。

符號約定：`<>` 是必填值，`[]` 是可省略值。Claude 使用
`/dhpk:<name>`；Codex 先用 `$flow-guide help`，再使用查到的
`$<public-name>`。

## 預設集合與常用入口

`manifests/install-profiles.json` 的 `common` collection 是唯一主要安裝預設。
`flow-guide`、`code-trace`、`failure-diagnose`、`flow-drive` 與 `change-verdict` 是常用入口，
不代表完整集合清單。Host 支援、集合內容與選裝方式請見[平台安裝 SSOT](./platform-installation.zh-TW.md)。

## 30 秒選入口

| 你要做什麼 | 先用什麼 | 邊界 |
|---|---|---|
| 不知道有哪些技能或參數 | `$flow-guide help`；單一技能用 `$flow-guide help <skill>` | 只讀 metadata，不載入 procedure 或執行目標 |
| 不知道該走哪條流程 | `$flow-guide route <task>` | 只給 route report；加 `--go` 最多 handoff 一個可用的 implicit target |
| 查政策、下一步或收尾 | `$flow-guide rules <query>`、`next <query>`、`close <query>` | 只讀 guidance，不取得 implementation 或 Git authority |
| 有一個明確且有界的 task | `$flow-drive <task-text\|task-file\|confirmed-spec-or-change-id>` | 使用目前 Host 實作並回報觀察到的驗證；`--help` 唯讀 |
| 還沒有 proposal 或 OpenSpec artifacts | 外部 `$openspec-propose`，再依流程使用 `$openspec-apply-change` | proposal authoring 不屬於 `flow-drive` |
| 要分組 Git commit | `$git-smart-commit` | `git-smart-commit` stable ID 與 public name 保持不變；需要明確 Git authority |

## Portable family

所有 canonical public name 都不加前綴；`/dhpk:` 只是 Claude plugin namespace。
每個 family 只保留一個窄入口，mode/selector 由 usage card 揭露。

| Family | 何時使用 | 可用 action / selector | 不負責 |
|---|---|---|---|
| [`flow-guide`](../skills/flow-guide/SKILL.md) | 需要 usage、路由、政策、下一步或收尾建議 | `help`、`route`、`rules`、`next`、`close` | 不執行 explicit-only target |
| [`flow-drive`](../skills/flow-drive/SKILL.md) | specification、目標與 acceptance 已確認 | 無 mode；confirmed change/spec；Host 有 sub-agent 工具時依 task kind 將工作派給 `SKILL.md` 所列 role | 不分類、選 route、author proposal 或 release |
| [`change-verdict`](../skills/change-verdict/SKILL.md) | 對 code、PR、security、tests、docs 或 risk 做唯讀判斷 | `code`、`pr`、`security`、`tests`、`docs`、`risk`、`pending`、`deps` | 不代替修復或 commit；`deps fix` 只在明確授權時交給 writer |
| [`diff-review`](../skills/diff-review/SKILL.md) | 針對 commit、branch 或 merge-base 以來的變更做獨立 Standards 與 Spec 審查 | `<fixed-point> [spec locator]` | 唯讀；docs、security、tests、risk verdict 改用 `change-verdict`；`change-verdict code` 包裝此 skill |
| [`code-trace`](../skills/code-trace/SKILL.md) | 探索程式、查歷史或選工具 | `explore`、`history`、`select-tool` | 不直接套用修復 |
| [`failure-diagnose`](../skills/failure-diagnose/SKILL.md) | 遇到原因未知的失敗、回歸或不穩定測試 | 無 mode；`<failure>` | 只回報由 Reproduction Check 支持的根因或 `BLOCKED`；不套用修復 |
| [`laravel`](../skills/laravel/SKILL.md) | Laravel 版本相容性與實作指引 | `5.4`、`6`、`7`、`8`、`9`、`10`、`11`、`mix` | 不再使用版本 note skill 名稱 |
| [`phpunit`](../skills/phpunit/SKILL.md) | PHPUnit 版本與測試相容性 | `9`、`10`、`11` | 不再使用版本 note skill 名稱 |

Flow Drive 接受 task 輸入與唯讀 `--help`；沒有 provider、worker、reasoner、planner
或 architect modifier。引號內 task 內容中的 flag 仍是 task 資料。`flow-guide route --go`
仍是獨立的有界 handoff，不會自動呼叫 Flow Drive。

## 仍常用的窄技能

這些技能保留原有能力，只有在觸發邊界成立時才明確呼叫：

| 技能 | 觸發 | 主要邊界 |
|---|---|---|
| [`tdd-workflow`](../skills/tdd-workflow/SKILL.md) | 透過已議定的 public seam 進行 tests-first 的功能或 bug 實作與 regression test（RED-GREEN-REFACTOR），或為指定 production seam 產生測試 | 不負責 Playwright 旅程（`e2e-runner`）、coverage／acceptance audit（`change-verdict`），以及僅 docs、格式或改名的工作 |
| [`lesson-learn`](../skills/lesson-learn/SKILL.md) | 對日期視窗或單一／當前 session、repo guardrail 與重複錯誤表做有證據的回顧，依 Enforcement Ladder 提出環境改善建議；僅限明確呼叫 | 不審查 diff、不診斷單一失敗、不套用修正 |
| [`module-design`](../skills/module-design/SKILL.md) | 需要 module boundary、deep-module 或 architecture decision | 不取代 OpenSpec proposal owner |
| [`php`](../skills/php/SKILL.md) | PHP 5.6／7.4／8.x 實作、審查、測試與 runtime 相容性 | 不用於框架專屬工作 |
| [`yii1`](../skills/yii1/SKILL.md) | Yii 1.1 backend 開發、回歸測試與靜態安全審計 | 不用於 Yii2 或非 PHP 專案 |
| [`legacy-characterization-tests`](../skills/legacy-characterization-tests/SKILL.md) | 重構前鎖定 legacy behavior | 不代替功能設計或一般 TDD |

Git、release、setup、review 與其他 skill 入口的完整清單在
[`docs/commands-index.md`](commands-index.md)。

## 0.54 退役與 operator 邊界

- `git-smart-commit` 保留原 stable ID/public name；`agy-commit` 退役，不產生 alias。
- Laravel/PHPUnit version note 名稱改由 family selector 承接。
- Harness governance 與專用技能 scoring／stocktake 已退役；基本套件不提供這些獨立入口。
- `feasibility-study`、`tech-spec`、`create-request` 不再是 dhpk discovery
  skill；提案交給外部 `$openspec-propose`，方案比較見
  [`feasibility comparison guidance`](./agent-guidance/feasibility-comparison.md)。
- `op-session` 不再是 skill；需要登入時由 operator 在 terminal 執行 `op signin`。

完整 21 筆 predecessor → replacement 對照、reason code 與 rollback pin 見
[`skill-platform-migration.zh-TW.md`](./skill-platform-migration.zh-TW.md#capability-family-retirement-ledger0540)。
歷史 0.47、0.52、0.53 ledger 保留在遷移文件，不代表目前可用 alias。

## Host 語法與選裝

| Host | 第一個檢查 | 邊界 |
|---|---|---|
| Claude Code | `/dhpk:flow-guide help` | 推薦以 `bash scripts/install.sh` 安裝，完成後重開 session |
| Codex CLI | `$flow-guide help` | 列出已安裝的 Codex surface，包含 common 的 `change-verdict` 入口 |
| Cursor | reload 後確認 Agent Plugin 或 project-local projection discovery | 安裝不等於 runtime；缺 client 時記 `NOT_RUN`、`BLOCKED` 或 `UNAVAILABLE` |
| AGY | receipt-owned 安裝後執行 `agy agents` | native load 與 runtime 分開；沒有 probe 就不宣稱直接 skill 語法 |

Codex 可先執行 `install-codex-skills.sh --plan --json --skill <stable-id>`
預覽選裝，再以同一 `--skill` 套用 install/update。Claude 使用
`/dhpk:flow-guide help` 尋找可用入口；目前安裝與選裝路徑請見[平台安裝 SSOT](./platform-installation.zh-TW.md)。
Cursor 與 AGY 依各自 inventory-selected package；未實作的動態單技能寫入不可寫成可用功能。

## 安裝選擇與證據

`common` collection 是唯一主要安裝預設。舊 `minimal`、`full` 與 `compat-v1`
選擇只保留作為歷史 receipt metadata，不是發布選項。Host 路徑與 receipt 證據
請見[平台安裝 SSOT](./platform-installation.zh-TW.md)。Local usage card 或 catalogue
只證明 metadata 已產生，不代表 skill runtime、測試、deployment、commit 或 release
已完成；交接時分開標示 `PASS`、`BLOCKED`、`NOT_RUN`、`UNAVAILABLE`。
