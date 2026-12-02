# Skill platform 整併、遷移與 Codex MCP 退休

> **語言**：[English](./skill-platform-migration.md) · **繁體中文**

本指南是 collision-safe skill platform 的升級契約，適用於維護者、Claude
marketplace 使用者、會把 dhpk 同步到 `.codex/` 的專案，以及同時安裝其他外部或全域 skill 的使用者。

目前 Codex/Cursor 安裝路徑與 rollback 邊界請以[平台安裝 SSOT](./platform-installation.zh-TW.md)為準。

`manifests/install-profiles.json` 的 `common` collection 是唯一主要安裝預設。
舊 `minimal`、`full` 與 `compat-v1` 選擇只保留作為歷史 receipt metadata，不是
發布選項。既有 receipt 在明確 migration 前保留原 selection。目前 Host 程序、
支援狀態與 lifecycle 邊界請以[平台安裝 SSOT](./platform-installation.zh-TW.md)為準。
結構成功不會把未觀察的 consumer 升級為 runtime 成功：應記錄 `NOT_RUN`，缺少
tooling 記為 `UNAVAILABLE`，prerequisite 失敗記為 `BLOCKED`。

## 目前契約

### 最後一批無前綴遷移

以下八筆 rename ledger 保留 stable identity、profiles 與 surfaces，rollback
固定 `0.67.0`，不新增 callable alias 或 Codex publication membership：

| 舊公開名稱 | 目前公開名稱 |
|---|---|
| `dhpk-deploy-list` | `deploy-list` |
| `dhpk-feature-verify` | `feature-verify` |
| `dhpk-issue-analyze` | `issue-analyze` |
| `dhpk-project-audit` | `project-audit` |
| `dhpk-repo-intake` | `repo-intake` |
| `dhpk-openspec-artifact-guard` | `openspec-artifact-guard` |
| `dhpk-legacy-characterization-tests` | `legacy-characterization-tests` |
| `dhpk-vue-2-notes` | `vue-2-notes` |

全部 canonical 公開名稱已無前綴，Claude 保留 `/dhpk:` namespace。未修改的
receipt-owned 目錄可遷移；本地修改或未受管理目錄保留並回報 conflict。回滾使用
ownership-aware installer。Characterization 保留 `legacy-code-characterization` ID。

`git-smart-commit` 與 `code-trace` 可直接搬移技能目錄，不需注入外部政策檔；
只有 `flow-guide` 保留 `standalone_dependencies`。Commit 安全邊界內聚於技能，
訊息格式優先遵循消費專案 Project Convention，再使用 bundled fallback。
`tdd-workflow` 與 `code-simplify` 由目前 Host／Model 直接執行，Host 有
sub-agent 工具時，`code-simplify` 預設平行執行四個唯讀角度 agent，單趟四角度檢視
為後備（見 [`skills/code-simplify/SKILL.md`](../skills/code-simplify/SKILL.md)）。兩個 Method 及 `code-trace` 的五種結果都返回
caller 並終止；Public Workflow 保留既有 progression。

| 關注點 | 目前實作 |
|---|---|
| Canonical source | `skills/<public-name>/` 下由 inventory 管理的 Skill package |
| Public identity | Stable ID 與 public name 由 distribution inventory 管理 |
| Inventory SSOT | `manifests/distribution-inventory.json` schema v2 |
| Module projection | `modules/*/skills/` 下由 inventory 選取的相對 symlink |
| Codex 專案 projection | 直接從 `.agents/skills/` 探索（[ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md)）加上實體 `.codex/agents/*.toml` 與 supporting assets；`--update` 會退役未變更的 `.codex/skills/<name>` 連結 |
| Codex native package | `plugins/dhpk/skills/` 下由 inventory 選取的實體 package，不使用 symlink |
| Codex 專案 receipt | `.codex/.dhpk-installed.json` schema v3（依 [ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md) 使用 `DHPK_INSTALLER_ROOT` 指定資料來源，絕不用 `CLAUDE_PLUGIN_ROOT`） |
| Claude 專案資產 | 透過 `scripts/setup/install-assets.sh` 維護獨立 Asset Receipt `.claude/dhpk/.dhpk-asset-receipt.json`（`dhpk.asset-receipt.v1`；未修改快照自動更新、`--force` 先時間戳記備份） |
| 預設 hooks | `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`SessionStart`、`SubagentStop` |
| 主要安裝預設 | `manifests/install-profiles.json` 的 `common` collection；舊選擇只保留為歷史 receipt metadata |
| Host publication | Membership 與必要 Host helper 由 distribution inventory 與 projection manifest 管理 |

目錄位置與 README 清單都不是權威來源。Inventory 管理 stable id、public name、
lifecycle、module 與 publication surface；validator 會將每個 projection 與它對齊。

### Module design 公開名稱遷移

`dhpk-module-design` 更名為 `module-design`；canonical source 路徑以
distribution inventory 中的 `module-design` entry 為準。
Stable ID `software-architecture`、capability ID、
四種 mode、參數與 Claude/Cursor surface selection 維持原契約。
Rename ledger 讓舊公開名稱指向目前 owner，供診斷與 receipt-owned 遷移使用；
它不安裝第二份相容技能。`software-architecture` legacy identifier 仍解析至同一 owner。

既有專案 receipt 只在舊檔案仍受管理且未修改時遷移。使用者修改或未受管理的
目的地維持既有 collision handling，rollback 使用記錄的 `0.64.4` release。
Generated package 與已安裝 consumer 會保留原發佈內容，直到各自 update flow
完成更新；canonical source 更名本身不代表 consumer 已更新。

Claude 呼叫方式為 `/dhpk:module-design`。Inventory 並未將此技能選入
`codex-sync` 或 `codex-native`；Codex 呼叫需要獨立的 discovery 證據，不能由
metadata 檔案推論可用。

## 呼叫語法

不同 host surface 刻意使用不同語法：

| Surface | 語法 | 範例 |
|---|---|---|
| Claude plugin skill（沒有 `commands/` 目錄） | `/dhpk:<public-skill-name>` | `/dhpk:change-verdict`（顯示名稱：`DHPK Change Verdict`） |
| Codex skill | discovery 後使用 `$<public-skill-name>` | 選取 discovery 顯示的 `DHPK Change Verdict` 列，再使用 `$change-verdict --mode code` |
| Cursor synced skill | `install-cursor-harness.sh` 之後的 `.cursor/skills/<public-skill-name>/` | 在 Cursor skill chooser 選取 `change-verdict`；保留 public name，不任意改名 |
| Codex guidance entry | discovery 後使用 `$flow-guide <help\|route\|rules\|next\|close> [--go] [query]` | `$flow-guide help flow-drive` |
| Codex implementation entry | discovery 後使用 `$flow-drive <task-text\|task-file\|confirmed-spec-or-change-id> [--help]` | `$flow-drive "修正收據總額並驗證。"` |

Codex 內建 command（`/hooks`、`/agent`）不是 dhpk 自訂 `/dhpk:*` command。
`flow-guide` 擁有唯讀 usage help、routing、policy、progression 與 closeout；`flow-drive`
是使用目前 Host 和 Model 的 explicit native task/help entry，沒有 dispatch selector。可用性證據是 receipt-owned 的
`.agents/skills/flow-guide` 或 `.agents/skills/flow-drive` 能解析為對應的 `$name`；`codex plugin list` 只是管理層
證據。若 family 未被發現，instruction routing 與明確 `/opsx:*` OpenSpec command
仍可用——不要宣稱 Codex 有可呼叫的缺少 `$name`。

Codex 參數採 progressive discovery：`$flow-guide help` 列出目前 catalogue，
`$flow-guide help <skill>` 回傳一張 metadata-only usage card。產生的 catalogue 是
[`codex-usage-catalog.json`](../skills/flow-guide/references/codex-usage-catalog.json)，
人類導覽見 [`codex-skill-usage.zh-TW.md`](codex-skill-usage.zh-TW.md)。Help 不會載入
目標 procedure，也不會授予其 authority。

`dhpk` prefix 仍是 Claude plugin namespace 的一部分。六個 family name 刻意使用未加
前綴的名稱，讓使用者選擇 task-shaped capability 而不必記住 predecessor 的
implementation name。`git-smart-commit` 維持原 public name 且獨立存在；不新增
`commit-craft`。OpenSpec proposal authoring 由外部 `$openspec-propose` 負責；
OnePassword 登入是 operator action `op signin`。

<a id="alias-free-retirement-ledger-0470"></a>

## Alias-free retirement ledger（0.47.0）

`manifests/distribution-inventory.json` 是 retirement identity 的 SSOT。
`retired_skills` 包含五筆 0.47.0 historical rows 及後續 retirement wave；下表是這些
historical row 的原 stable identity、`reasonCode`、
replacement 指引與 rollback pin 的文件投影。Retirement row 只供診斷 metadata 使用：
generated usage catalog 可以保留原名稱，用來回傳退役診斷。這些紀錄不會讓技能
變成可呼叫項目，也不會加入 discovery 或套件成員清單。

| Former stable ID | Former public name | `reasonCode` | Replacement guidance | `rollback.release` |
|---|---|---|---|---|
| `bug-fix` | `dhpk-bug-fix` | `merged-into-adaptive-workflow` | current successor `flow-guide` `route`；0.47.0 historical route was `adaptive-dev-workflow`（`bug` mode） | `0.46.1` |
| `feature-dev` | `dhpk-feature-dev` | `merged-into-adaptive-workflow` | current successor `flow-guide` `route`；0.47.0 historical route was `adaptive-dev-workflow`（`feature` mode） | `0.46.1` |
| `post-dev-test` | `dhpk-post-dev-test` | `split-by-test-level` | stable ID `tdd`；Claude `/dhpk:tdd-workflow`；Codex `$tdd-workflow`（`unit-integration` mode）；agent `e2e-runner`（`playwright-journey` mode） | `0.46.1` |
| `codex-brainstorm` | `dhpk-codex-brainstorm` | `merged-into-architect-mode` | stable ID `software-architecture`；Claude `/dhpk:module-design`（`adversarial` mode）；目前未選入 Codex | `0.46.1` |
| `de-ai-flavor` | `dhpk-de-ai-flavor` | `model-default-capability-removal` | `model-default` 指引；沒有 successor package | `0.46.1` |

### Direct-host 呼叫邊界

這是 release-prep 文件：checked-in package/provenance metadata 在最終 clean release
commit 發布 `0.47.0` 前仍綁定 `0.46.1`。

能接收 skill identity 的 dhpk-owned helper、package 與 receipt-bound installation
interface 可以攔截上述 row，回報包含 release、reason 及 successor 或 model-default
指引的穩定非零 retirement diagnostic。`scripts/run-skill.sh` 是其中一個 helper seam；
receipt-bound planning/update 會回報 retirement evidence，但不會 materialize alias。外部
host 直接呼叫 Skill 時會繞過這些 dhpk-owned seam；回應仍由 host 擁有，可以是
`unknown-skill`。dhpk 不宣稱 unsupported direct invocation 可被攔截，也不宣稱舊名稱
仍可解析。

Rollback 是 version pinning，不是 hidden aliasing：請透過 receipt-bound installation
path pin 並重新安裝最後相容的 release，不要重建退休 package 或 discovery alias。下方
Codex MCP capability retirement 以仍帶有該 grant 的最後相容 release `0.51.0` 為 pin。

<a id="alias-free-codex-mcp-retirement-ledger"></a>

## Alias-free Codex MCP capability retirement ledger（0.52.0）

這是本次 migration 退休的九個 MCP-backed capability identity 的歷史專用 ledger，不是
active route registry：任何 former MCP identity 都不是 alias、generated package、discovery
target 或 hidden fallback。Parity matrix 記錄完整 capability evidence；本表記錄 identity
處置與 rollback pin。

| Former stable ID | Former MCP-facing identity | Replacement owner and behavior | `reasonCode` | `rollback.release` |
|---|---|---|---|---|
| `codex-architect` | `dhpk-codex-architect` | `module-design`；current-model design/review/compare/adversarial mode，只能明確選用 `codex exec` | `migrated-to-module-design` | `0.51.0` |
| `codex-implement` | `dhpk-codex-implement` | `flow-drive`；current-model decomposition、implementation、verification、review 與 bounded retry loop（`implement` mode） | `migrated-to-backend-neutral-implement` | `0.51.0` |
| `codex-code-review` | `dhpk-change-review` 的 MCP default | `dhpk-change-review --backend cli`；current-model default 與明確 CLI review，不提供 MCP fallback | `migrated-to-cli-review-owner` | `0.51.0` |
| `doc-review` | `dhpk-doc-review` 的 MCP review/reply | `dhpk-doc-review`；portable 五維 review 與 gate，只能明確選用 `codex exec` | `migrated-to-portable-review` | `0.51.0` |
| `test-review` | `dhpk-test-review` 的 MCP review/reply | `dhpk-test-review`；portable sufficiency、edge-case、quality 與 AC-trace review；generation 仍由 `dhpk-tdd-workflow` 負責 | `migrated-to-portable-review` | `0.51.0` |
| `codebase-exploration` | `dhpk-codebase-exploration` 的 MCP dual perspective | `dhpk-codebase-exploration`；current-model trace 加 isolated 或明確選取的 CLI second opinion | `migrated-to-isolated-perspective` | `0.51.0` |
| `feature-verify` | `dhpk-feature-verify` 的 MCP P5 verdict | `feature-verify`；目前 Host／Model 給出 verdict，可明確選用獨立 review | `migrated-to-explicit-reviewer` | `0.51.0` |
| `issue-analyze` | `dhpk-issue-analyze` 的 fresh MCP verdict | `issue-analyze`；目前 Host／Model classification，可選用獨立意見 | `migrated-to-explicit-reviewer` | `0.51.0` |
| `feasibility-study` | `dhpk-feasibility-study` 的 MCP discussion/reply | `dhpk-feasibility-study`；current-model options/comparison 加 isolated 或明確選取的 CLI opinion | `migrated-to-explicit-reviewer` | `0.51.0` |

每一列的 rollback path 都相同：pin 並透過 receipt-bound installation flow 重新安裝仍帶有
MCP grant 的最後相容 `0.51.0` release。不要在目前 release 把這些名稱恢復成 discovery
alias，也不要加入靜默 MCP retry。八列（issue 與 feasibility owner 刻意共用一列）及其 migration evidence 請見
[capability-parity matrix](./codex-mcp-capability-parity.md)。

## 歷史 0.53 capability families

前一波在 `0.53.0` 退休的 22 個 first-party discovery identity，當時由六個
mode-shaped family 承接。本段保留為 0.53 歷史紀錄；目前 0.54 family 契約與第二波
retirement ledger 見下方。前身 stable ID 只存在歷史 retirement metadata。

| 0.53.0 的 family | Modes | 保留的 predecessor contract |
|---|---|---|
| `skill-scope` | `health`、`judge`、`stocktake`、`scout` | skill health、quality、inventory 與 discovery 檢查 |
| `skill-forge` | `create`、`distill-rules` | skill authoring 與 rule distillation |
| `flow-guide` | `classify`、`policy`、`next`、`checklist` | workflow classification、execution policy、progression 與 closeout |
| `flow-drive` | `route`、`implement` | deterministic routing 與 ordered implementation |
| `change-verdict` | `code`、`pr`、`security`、`tests`、`docs`、`risk` | 唯讀的 code、PR、security、test、documentation 與 risk verdict |
| `code-trace` | `explore`、`diagnose`、`history`、`select-tool` | code exploration、root-cause、history 與 tool-selection trace |

各 mode 的細節機制留在各 family 的 conditional reference；沒有 compatibility alias，也沒有重複的 predecessor package。

## Capability-family retirement ledger（0.53.0）

Inventory 準確擁有 22 筆 alias-free row。每筆都使用
`reasonCode: capability-family-consolidation`、rollback `0.52.0`，並指向一個
family mode（下方註明的兩筆除外）。下表是這個 closed mapping 的文件投影，不是 discovery 或 compatibility
registry。

| Former stable ID | Former public name | Replacement family/mode | `reasonCode` | `rollback.release` |
|---|---|---|---|---|
| `skill-health-check` | `dhpk-skill-health-audit` | `skill-scope` / `health` | `capability-family-consolidation` | `0.52.0` |
| `skill-judge` | `dhpk-skill-quality-judge` | `skill-scope` / `judge` | `capability-family-consolidation` | `0.52.0` |
| `skill-stocktake` | `dhpk-skill-stocktake` | `skill-scope` / `stocktake` | `capability-family-consolidation` | `0.52.0` |
| `skill-scout` | `dhpk-skill-scout` | `skill-scope` / `scout` | `capability-family-consolidation` | `0.52.0` |
| `create-skill` | `dhpk-create-skill` | model default（原為 `skill-forge` / `create`） | `capability-family-consolidation` | `0.52.0` |
| `rules-distill` | `dhpk-rules-distill` | model default（原為 `skill-forge` / `distill-rules`） | `capability-family-consolidation` | `0.52.0` |
| `adaptive-dev-workflow` | `dhpk-adaptive-dev-workflow` | `flow-guide` / `classify` | `capability-family-consolidation` | `0.52.0` |
| `dhpk-execution-policy` | `dhpk-execution-policy` | `flow-guide` / `policy` | `capability-family-consolidation` | `0.52.0` |
| `next-step` | `dhpk-next-step` | `flow-guide` / `next` | `capability-family-consolidation` | `0.52.0` |
| `execution-checklist` | `dhpk-execution-checklist` | `flow-guide` / `checklist` | `capability-family-consolidation` | `0.52.0` |
| `do` | `dhpk-do` | `flow-drive` / `route` | `capability-family-consolidation` | `0.52.0` |
| `implement` | `dhpk-implement` | `flow-drive` / `implement` | `capability-family-consolidation` | `0.52.0` |
| `codex-code-review` | `dhpk-change-review` | `change-verdict` / `code` | `capability-family-consolidation` | `0.52.0` |
| `pr-review` | `dhpk-pr-review` | `change-verdict` / `pr` | `capability-family-consolidation` | `0.52.0` |
| `security-review` | `dhpk-security-review` | `change-verdict` / `security` | `capability-family-consolidation` | `0.52.0` |
| `test-review` | `dhpk-test-review` | `change-verdict` / `tests` | `capability-family-consolidation` | `0.52.0` |
| `doc-review` | `dhpk-doc-review` | `change-verdict` / `docs` | `capability-family-consolidation` | `0.52.0` |
| `risk-assess` | `dhpk-risk-assess` | `change-verdict` / `risk` | `capability-family-consolidation` | `0.52.0` |
| `code-explore` | `dhpk-codebase-exploration` | `code-trace` / `explore` | `capability-family-consolidation` | `0.52.0` |
| `bug-investigation` | `dhpk-root-cause-investigation` | `failure-diagnose` | `capability-family-consolidation` | `0.52.0` |
| `git-investigate` | `dhpk-git-history-investigation` | `code-trace` / `history` | `capability-family-consolidation` | `0.52.0` |
| `tool-routing` | `dhpk-tool-routing` | `code-trace` / `select-tool` | `capability-family-consolidation` | `0.52.0` |

0.65.0 退休了 `skill-forge` 本身（reason code `third-party-text-overlap`），所以
`create-skill` 與 `rules-distill` 兩筆 row 現在改指向 model default，而不是 family mode。

## 0.54 capability family 歷史與 retirement

0.54 引入下表所列的 portable family。0.65 的 optional-tool retirement 已移除
`skill-scope` 與 `harness-govern`；它們不是目前的入口。下表記錄該次 release
的介面，不代表目前可用選項。目前 public name 由
`manifests/distribution-inventory.json` 管理。

| 0.54 family | Interface | 該 release 的邊界 |
|---|---|---|
| `skill-scope` | `health`、`judge`、`stocktake`、`scout` | explicit governance handoff |
| `flow-guide` | `help`、`route`、`rules`、`next`、`close` | read-only guidance；`route --go` 是單一 bounded handoff |
| `flow-drive` | confirmed specification 或 change；無 mode | explicit-only implementation |
| `change-verdict` | `code`、`pr`、`security`、`tests`、`docs`、`risk` | read-only review |
| `code-trace` | `explore`、`history`、`select-tool` | evidence-backed investigation |
| `failure-diagnose` | 獨立 skill；無 mode | 以 Reproduction Check 把關的失敗診斷（原 `code-trace --mode diagnose`） |
| `laravel` | selectors `5.4`、`6`、`7`、`8`、`9`、`10`、`11`、`mix` | version selection；只載入一份 reference |
| `phpunit` | selectors `9`、`10`、`11` | version selection；只載入一份 reference |
| `harness-govern` | `health`、`budget`、`fill`、`revise`、`sync` | explicit harness governance |

Inventory 的 `usage` contract 擁有 Codex syntax、actions、options、authority 與
examples。使用者可用 `$flow-guide help` 或 `$flow-guide help <skill>` 查詢；產生的
metadata-only catalogue 與人類指南見
[`docs/codex-skill-usage.zh-TW.md`](codex-skill-usage.zh-TW.md)。`git-smart-commit`
維持既有名稱並獨立存在，不新增 `commit-craft` family。OpenSpec proposal authoring
由外部 `$openspec-propose` skill 負責；OnePassword 設定是 operator action
`op signin`。

Proposal 尚未確認時，請參考 [OpenSpec authoring handoff](./agent-guidance/openspec-authoring.md)；
需要比較方案時，使用 [feasibility comparison guidance](./agent-guidance/feasibility-comparison.md)，
不要把這兩種工作混入 `flow-drive` implementation。

### Capability-family retirement ledger（0.54.0）

Inventory 準確擁有新增的 21 筆 alias-free row。每筆 rollback 至 `0.53.0`；retirement
只供診斷 metadata 使用，不會成為 discovery alias 或 generated package。

| Former stable ID | Former public name | Replacement | `reasonCode` | `rollback.release` |
|---|---|---|---|---|
| `laravel-5.4-notes` | `dhpk-laravel-5-4-notes` | `laravel` / selector `5.4` | `version-family-alias-removal` | `0.53.0` |
| `laravel-6-notes` | `dhpk-laravel-6-notes` | `laravel` / selector `6` | `version-family-alias-removal` | `0.53.0` |
| `laravel-7-notes` | `dhpk-laravel-7-notes` | `laravel` / selector `7` | `version-family-alias-removal` | `0.53.0` |
| `laravel-8-notes` | `dhpk-laravel-8-notes` | `laravel` / selector `8` | `version-family-alias-removal` | `0.53.0` |
| `laravel-9-notes` | `dhpk-laravel-9-notes` | `laravel` / selector `9` | `version-family-alias-removal` | `0.53.0` |
| `laravel-10-notes` | `dhpk-laravel-10-notes` | `laravel` / selector `10` | `version-family-alias-removal` | `0.53.0` |
| `laravel-11-notes` | `dhpk-laravel-11-notes` | `laravel` / selector `11` | `version-family-alias-removal` | `0.53.0` |
| `laravel-mix-notes` | `dhpk-laravel-mix-notes` | `laravel` / selector `mix` | `version-family-alias-removal` | `0.53.0` |
| `phpunit-9-modern` | `dhpk-phpunit-9-modern` | `phpunit` / selector `9` | `version-family-alias-removal` | `0.53.0` |
| `phpunit-10-notes` | `dhpk-phpunit-10-notes` | `phpunit` / selector `10` | `version-family-alias-removal` | `0.53.0` |
| `phpunit-11-notes` | `dhpk-phpunit-11-notes` | `phpunit` / selector `11` | `version-family-alias-removal` | `0.53.0` |
| `claude-health` | `dhpk-claude-health` | `harness-govern` / `health` | `remaining-capability-family-consolidation` | `0.53.0` |
| `harness-budget` | `dhpk-harness-budget` | `harness-govern` / `budget` | `remaining-capability-family-consolidation` | `0.53.0` |
| `harness-fill` | `dhpk-harness-fill` | `harness-govern` / `fill` | `remaining-capability-family-consolidation` | `0.53.0` |
| `harness-revise` | `dhpk-harness-revise` | `harness-govern` / `revise` | `remaining-capability-family-consolidation` | `0.53.0` |
| `multi-ai-sync` | `dhpk-cross-agent-sync` | `harness-govern` / `sync` | `remaining-capability-family-consolidation` | `0.53.0` |
| `agy-commit` | `dhpk-agy-commit` | `git-smart-commit` | `remaining-capability-family-consolidation` | `0.53.0` |
| `feasibility-study` | `dhpk-feasibility-study` | `software-architecture` / `compare` | `remaining-capability-family-consolidation` | `0.53.0` |
| `tech-spec` | `dhpk-tech-spec` | external `openspec-propose` / `propose` | `openspec-authoring-consolidation` | `0.53.0` |
| `create-request` | `dhpk-create-request` | external `openspec-propose` / `propose` | `openspec-authoring-consolidation` | `0.53.0` |
| `op-session` | `dhpk-onepassword-session` | operator action `onepassword-cli` / `signin` | `operator-action-capability-removal` | `0.53.0` |

這些 row 不發布 compatibility alias。Projection migration 仍會保護已編輯或 user-owned
project file；rollback 是 pin 並重新安裝 0.53.0，不是在 0.54 重建退休名稱。

退役的 OnePassword wrapper 不是 credential migration 工具。從 0.53.0 升級的
operator 必須執行 `op signout`、確認沒有 process 仍依賴舊 session、檢查
`~/.op-claude-session` 的 ownership 與內容政策，再依 operator 的安全檔案流程
移除 legacy cache。Automation 不得代為讀取、輸出、複製、撤銷或刪除該檔案。
後續存取改用互動式 `op signin` operator action，並限制在所需的最小 account 與
vault scope。

## 整併後的 hooks 與 commands

預設 hook surface 有以下明確責任：

1. 保護敏感路徑的編輯。
2. Bash 前合併 shell safety 與 Git/review-debt 檢查。
3. Bash 後記錄驗證通過（`PostToolUse`），並鎖定連續驗證失敗（`PostToolUseFailure`）；預設僅提示。
4. Session start 時輸出 core dispatch delta；stack module 的驗證與啟用由 `dhpk-stacks` 的 SessionStart hook 執行。
5. Subagent stop 時清理已停止 fast-worker 的 liveness state。

Reviewer 的選擇由 orchestrator 負責且為建議性質；hook 不會強制執行 review gate。

Formatting、lint、Docker probe、prompt hint、session snapshot
與其他 advisory 工作都改為 consumer 明確啟用的 extension，而非預設 hook。見
[Hook extension model](./hook-extension.zh-TW.md)。

Skill 一律保留 `/dhpk:<name>` namespace（Claude）。Cursor 使用同步的 skill。
Codex 使用 `$flow-guide` 做 discovery 與 guidance、使用 `$flow-drive` 做已確認變更的
implementation，沒有 `/dhpk:do`。主要入口為：

- `$flow-guide <help|route|rules|next|close> [--go] [query]`：Codex guidance。
- `$flow-drive <task-text|task-file|confirmed-spec-or-change-id>`：Codex 有界 native task；`--help` 唯讀。
- `/dhpk:flow-guide <help|route|rules|next|close> [query]`：Claude 明確呼叫 guidance。
- `/dhpk:flow-drive <task-text|task-file|confirmed-spec-or-change-id>`：Claude 明確呼叫 task；`--help` 唯讀。
- `/dhpk:change-verdict --mode <code|pr|security|tests|docs|risk>`：唯讀 review variants。
- `/dhpk:precommit`，需要時搭配 `--fast`。
- `/dhpk:harness-setup --install hooks|rules|scripts|all`：設定與 asset 安裝。

上述五個 `0.47.0` retirement 與九個 `0.52.0` Codex MCP capability retirement 都不發布
discovery 或 compatibility alias。若另有文件化的相容期限而保留無關 command alias，它
不是 retired skill record，也不能取代上述任何名稱。

## 升級 Claude marketplace 安裝

```bash
# user scope 安裝（CLI 預設）
claude plugin update -y dhpk@dhpk
# project scope 安裝
claude plugin update --scope project -y dhpk@dhpk
```

請使用與 plugin 安裝時相同 scope 的指令。CLI 預設使用 user scope；在沒有
TTY 的環境（例如 CI）執行更新時，請加上 `-y`／`--yes`。

啟動新的 Claude session 或執行 `/reload-plugins`。確認 `/dhpk:harness-setup`、
`/dhpk:flow-guide`、`/dhpk:flow-drive` 與 `/dhpk:change-verdict` 都能解析。Marketplace 不會更新專案本地複製的
舊 dhpk skill；只有在確認它們已重複且有版控或其他可恢復方式後才移除。

## 升級專案本地 Codex projection

更新 Claude plugin 後，在專案根目錄執行（依
[ADR-0038](adr/0038-resolve-runtime-resources-from-the-owning-package.md) 以
`DHPK_INSTALLER_ROOT=/path/to/dhpk` 明確指定資料來源；`CLAUDE_PLUGIN_ROOT` 絕不
用於選擇 Codex/Cursor 安裝資料）：

```bash
DHPK_INSTALLER_ROOT=/path/to/dhpk bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --update --plan --json
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh --migrate --update
# 或透過統一生命週期 CLI：
dhpk-install codex-sync update --project-root "$PWD"
```

依 [ADR-0042](adr/0042-codex-direct-shared-projection-discovery.md)，Codex 直接由
`.agents/skills/` 探索專案技能，`--update` 會在驗證 Skill Identity 存在於
`.agents/skills/` 後，自動退役未修改且由 receipt 擁有的 `.codex/skills/<name>` 連結或
副本（若 source checkout 的 `.agents/skills` 需要執行 `npm run sync:local-skills`，則回報
`COMPATIBILITY_PROJECTION_STALE`）。

Schema-v3 receipt 會記錄每個 managed skill、agent 與 supporting asset 的 stable id、
public name、destination、source、mode 與 fingerprint。`--plan --json` 會輸出結構化
修復建議（`READY` exit `0`、`CHANGES_PENDING` exit `1`、`BLOCKED` exit `2`，含
`reasonCode`、`receiptVersion`、`journalVersion`、`affectedPaths` 及 `0.69.x`／
`0.74.x` 等過渡版本指引）。Migration 只接管內容未變更且完全吻合的 legacy destination；
使用者自有、已編輯、重新指向、格式錯誤、無法判定或 collision 的內容一律保留並回報。

針對 Claude 專案資產（`.claude/dhpk`），`scripts/setup/install-assets.sh` 維護獨立的
Asset Receipt（`.claude/dhpk/.dhpk-asset-receipt.json`，`dhpk.asset-receipt.v1`）並支援
`--plan --json`，會自動更新未修改的舊快照，並在 `--force` 覆寫前將差異檔案備份至
`.claude/dhpk/.dhpk-asset-backups/<UTC timestamp>/`。所有生命週期入口皆會將去識別化診斷
紀錄附加至 Install History（`DHPK_INSTALL_HISTORY_FILE`，可用
`DHPK_NO_INSTALL_HISTORY=1` 停用）。

可用操作：

| Flag | 契約 |
|---|---|
| `--copy` | Materialize 實體檔；適合 plugin root 可能消失的可攜情境。 |
| `--update` | 依目前 plugin root 對齊 receipt-owned entry，並退役未修改的 `.codex/skills/<name>` 重複項目。 |
| `--migrate` | 接管完全吻合且未變更的 legacy destination，重新命名為目前 public name。 |
| `--plan --json` | 唯讀對齊計畫，回傳結構化 `READY`／`CHANGES_PENDING`／`BLOCKED` 修復建議。 |
| `--uninstall` | 只移除未變更且 receipt-owned 的 entry；保留已編輯、orphan 與無關檔案。 |
| `--force` | 只略過 project-root heuristic；永遠不繞過 ownership 或 filesystem safety。 |

不要刪除整個 `.codex/`，其中可能有專案自有的 agent、skill、MCP 設定與 hook。

## 驗證

維護者與操作者應執行：

```bash
dhpk-install status --all --project-root "$PWD" --strict --json
node scripts/ci/check-duplicate-discovery.js --project-root "$PWD"
node scripts/ci/validate-distribution.js
node scripts/ci/validate-openai-metadata.js
bin/dhpk distribution codex-native verify --json
node scripts/release/release-rehearsal.js --offline --json
node tests/run-all.js
```

Distribution validator 會檢查 inventory 管理的 canonical package 與 project/native
projection；也會檢查 module/Codex
projection 的相對 symlink，以及 native package 的實體檔案政策。上述九個 MCP
capability identity 只存在 ledger，不屬於 active publication。

## 第三方文字重疊退休（0.65.0）

2026-10-03 起，下列項目因含有未保留授權聲明的第三方文字，已從所有 package 移除。
每個 skill 都有 alias-free retirement row：`reasonCode: third-party-text-overlap`、
`model-default` replacement，rollback release 為 `0.64.4`。

| 移除項目 | 類型 |
|---|---|
| `agent-architecture-audit`（`dhpk-agent-architecture-audit`） | skill |
| `skill-forge` | skill |
| `spec-mine` | skill 與 `/dhpk:spec-mine` command |
| `agent-evaluator` | agent |
| `spec-miner` | agent |

## Rollback

遷移前先 commit 或 snapshot `.codex/` 與 receipt。若 migration 回報 collision，請勿
強制刪除；還原 snapshot 或處理特定的 user-owned destination，再重跑
`--migrate --update`。若要停止 dhpk 專案同步，執行 `--uninstall`；它會保留已修改與
無關的 entry。

若遷移後 Codex capability regression，請 pin 仍帶有 MCP grant 的最後相容 `0.51.0`
release。不要在目前 release 重新引入 hidden MCP fallback，也不要重建已退休 identity。

Canonical source 與產生出的 native package 不可平行手動修改。只編輯
`skills/<public-name>/`，重新產生 native package、驗證，再將 source 與 generated artifact
一起提交。
