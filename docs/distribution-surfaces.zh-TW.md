# Distribution surfaces — lifecycle、publication 與 host 限制

> **語言**：[English](./distribution-surfaces.md) · **繁體中文**

## 驗收適用性

結構與 package 證據可以完成適用的安裝契約，但 native consumer observation
仍是獨立、按觸發條件執行的要求。不得將 experimental surface 升級，也不得把
`NOT_RUN`、`UNAVAILABLE` 或 `BLOCKED` 改成 runtime success。所有權、provenance、
共存、唯一 discovery、rollback 與 publication authorization 維持不變。

本文件說明 dhpk 如何決定每個 skill/module 會進入哪個 consumer surface，以及各
host 能與不能過濾的內容。所有數值與歸屬以
`manifests/distribution-inventory.json` 為 SSOT。

精確安裝命令、支援層級、status vocabulary、consumer evidence 與 rollback 請以
[平台安裝 SSOT](./platform-installation.zh-TW.md)為準。
Projection 與 ownership 決策記錄於
[ADR-0009](adr/0009-distribution-projection-and-orchestration-ownership.md)。

## OpenAI submission artifact

Skills-only OpenAI submission builder 已實作；產物仍是 submission candidate，
不代表 plugin 已安裝或發布。公開 listing、consumer workflow、平台 scans 與
marketplace publication 是分開的驗收狀態；命令與目前 release checklist 見
[提交準備 SSOT](./openai-submission.zh-TW.md)。

保留 Host 的預設 builder 共用相同的入口與其 bundled 子技能資源；
Host 專用列與公開提交 catalog 分開。Cursor 引用 Agent-owned common 入口。
實體 package membership 由 generated metadata 記錄，不另維護數量表，也不能
當作 consumer discovery 證據。Standalone 保留既有規則；publication profile
旗標已退休。

`bin/dhpk distribution openai-submission` 從
[已接受的 marketplace catalog](contracts/marketplace-catalog.md)
產製 skills-only portable package。套件包含 root `plugin.json`、
`skills/` 下的公開 owner 及其 contained 子技能資源；排除 Host-only
與 withdrawn 技能。

Manifest 由 `manifests/listing-metadata.json`（listing metadata 位於
`extensions["com.openai"].interface`）與 `package.json` 版本產生；`--manifest`
為選用覆寫，版本必須相同。來源 checkout 必須乾淨；比較重複產製結果時，
請使用 checkout 外的輸出目錄：

```bash
bin/dhpk distribution openai-submission generate --output /tmp/dhpk-openai-artifact --json
bin/dhpk distribution openai-submission validate --output /tmp/dhpk-openai-artifact --json
bin/dhpk distribution openai-submission verify --output /tmp/dhpk-openai-artifact --json
```

產製程序會先驗證完整 catalog，再發布 `package.zip` 與
`provenance.json` sidecar。Sidecar 綁定來源 identity、selection、
archive digest 與解開後的檔案 fingerprints。覆蓋輸出須有有效的
owner receipt：雙檔輸出中的 ZIP 必須通過結構驗證，sidecar 的 schema、
surface、archive digest 與解開後的 fingerprints 必須符合該 ZIP。
輸入無效時保留既有 artifact。此路由不支援
`--profile`、`--skill` 或 `--standalone` 部分選取。

這些命令的 `PASS` 表示本地結構證據。Consumer 執行、官方 scans、
portal submission 與公開 publication 是分開的證據狀態。
`manifests/discovery-budgets.json` 的靜態 catalog 上限也不代表
已通過 rendered consumer discovery 或 token-budget 驗收。

## Lifecycle model

每個 consumer-reachable skill 與 module 只允許一個 lifecycle：

| Lifecycle | 含意 |
|---|---|
| `promoted` | 廣泛適用的核心 workflow skill。 |
| `optional` | Opt-in stack module skill 或 module 本身。 |
| `experimental` | 尚未對目標 surface 完成 host 驗證。 |
| `deprecated` | 已離開 promoted publication，但 compatibility window 期間保留 canonical source 與 migration guidance。 |

Publication surface 包含 `claude-core`、`claude-module`、`codex-sync`（支援的
`install-codex-skills.sh` 路徑）、`codex-native`（實驗性的 marketplace package）、
`agent-plugin`、`cursor-plugin`、`agy-plugin` 與 `cursor-sync`（支援的
`install-cursor-harness.sh` project-local 路徑）。`agent-plugin`、
`cursor-plugin` 與 `agy-plugin` 分別代表 Agent Plugin、Cursor 與 AGY publication package；
`cursor-sync` 是 consumer `.cursor/` 的 Codex 對應路徑。shared portable skill
ownership 與 Cursor-native overlay 規則見下節。
目錄位置與 README prose 不是權威來源。`gen-distribution-inventory.js --write` 只會在
inventory 不存在時建立，或更新既有 v1 inventory 中可辨識的 canonical skill。既有 v2
inventory 屬於人工維護的 policy；`--write` 會在 atomic file replacement 前以非零狀態
拒絕並保持原始 bytes 不變。只有更新 digest 時使用
`--refresh-supporting-digests`；有意調整 v2 membership 時，必須經過 review 的 inventory
編輯或 reconciliation workflow。Canonical path 若不符合兩種已辨識格式，會 fail closed
並回報該 path，不會猜測 ownership 或 surface policy。`validate-distribution.js` 會比對
canonical package、module catalog、Codex metadata 與 inventory。

同一份 inventory 的 `supporting_assets` 也管理 Codex projection 的 trap sheet、
contract 與 execution policy。Installer 會把每個 materialized asset 記錄到 schema-v3
`.codex/.dhpk-installed.json`，確保乾淨 consumer projection 中的 agent reference 可達。

## Projection contract 與 rollback

所有已 cutover 的 publication surface 都遵循同一條 ownership 流程：

```text
inventory projection_contract
  -> compileDistribution（純 immutable plan）
  -> surface adapter 只 render 已規劃輸出
  -> ProjectionArtifactStore staging 並 atomic publish
  -> verifyDistribution(stage) 回傳 plan/artifact-bound evidence
```

`manifests/distribution-inventory.json` 是 selection、lifecycle、surface
membership、physical owner、transform、destination、verification stage 與 symlink
policy 的 SSOT。Adapter 只能產生 consumer-native bytes 與觀察結果，不能自行加入
entry、寫檔、重新擁有 artifact 或提升支援等級。`ProjectionArtifactStore` 是 managed
projection tree 的唯一 writer；staging 或驗證失敗時，上一份 accepted artifact 必須
保持不變。Rollback 應透過同一個 CLI/store 路徑恢復上一份 accepted artifact，不要直接
編輯 generated tree 或改動 canonical source。Store 的保證止於 activation verification：驗證後、
移除前一份 tree 的 backup 之前，寫入既有 tree 的內容不會被偵測，且可能隨 backup 一併遺失；store
對外部寫入者沒有 lock。Sync 執行期間請勿編輯 projection。

Symlink policy 是 closed、fail-closed vocabulary：`forbid`、`contained-relative`、
`declared-source-relative`。預設是 `forbid`；contained link 必須留在 artifact owner
內，declared-source-relative link 必須是相對、由 plan 宣告、由 destination root 擁有，並
解析到 plan 綁定的 canonical source root。保留的 `codex-sync` 與 `cursor-sync`
compatibility route 可使用最後一種；absolute 或未宣告 symlink 一律拒絕。

Verification 必須綁定 stage。`structural` 與 `package` 的 `PASS` 只代表已檢查的
artifact/package claims；`consumer-runtime` 必須有真實 consumer probe。前兩者不能宣稱
runtime support，也不能讓 experimental surface 自動畢業。Evidence verdict 維持封閉
集合：`PASS`、`FAIL`、`NOT_RUN`、`NOT_CONFIGURED`、`SKIP_INCOMPATIBLE`、`BLOCKED`、
`UNAVAILABLE`。

## Published Package 與 on-demand 建置

依 [ADR-0041](adr/0041-instruction-only-directory-plugin.md)，repository 提交三個 Published Package（另加 `dhpk-stacks`）；依 [ADR-0040](adr/0040-two-published-packages.md)，
其餘 Host 套件在需要時才建置。請勿在同一個 Claude session 同時啟用 `dhpk`（Full Plugin）與
`dhpk-lite`（Directory Plugin），因為兩者的 skill 與 subagent 重疊。

| 套件 | 位置 | 對象 | 取得方式 |
| --- | --- | --- | --- |
| Full Plugin（`dhpk`） | `dist/claude-marketplace/package` | Claude Code（Repository Marketplace） | `/plugin install dhpk@dhpk` |
| `dhpk-stacks` | `dist/claude-marketplace/stacks-package` | Claude Code；需要 Full Plugin | `/plugin install dhpk-stacks@dhpk` |
| Directory Plugin（`dhpk-lite`） | `dist/claude-directory/package` | Claude Code（Official Plugin Directory，純指引） | Official Claude Plugin Directory（`dhpk-lite`） |
| Public Plugin（`dhpk`） | `plugins/dhpk` | Codex 與 ChatGPT Work | Public Plugins Directory，或 `codex plugin add dhpk@dhpk` |
| `dhpk-agent` | `dist/on-demand/dhpk-agent` | Agent Plugins 1.0.0 client | Release 壓縮檔，或 `bin/dhpk distribution build agent-plugin` |
| `dhpk-cursor` | `dist/on-demand/dhpk-cursor` | Cursor | Release 壓縮檔，或 `bin/dhpk distribution build cursor-plugin` |
| `dhpk-agy` | `dist/on-demand/dhpk-agy` | AGY | Release 壓縮檔，或 `bin/dhpk distribution build agy-plugin` |

`dist/on-demand/` 已被 Git 忽略。Release workflow 會建置三個 on-demand 套件，並把
`dhpk-agent`、`dhpk-cursor`、`dhpk-agy` 壓縮檔附在每個 GitHub Release。各 Host
surface 維持獨立：建置 Cursor 或 AGY 不會改動 Published Package。

## Standard Agent Plugin 與 Cursor native ownership

Platform capability matrix 讓相同的 portable skill 只有一個 physical publication
owner：`dist/on-demand/dhpk-agent/skills/`。Standard Agent Plugin 擁有這份 generated tree；
`dist/on-demand/dhpk-cursor/` 預設只放 Cursor-native rules、agents、hooks 與
variables。Cursor provenance 會記錄 shared stable IDs 與
`dist/on-demand/dhpk-agent/skills/` source，但不建立第二份 `skills/`。只有明確 matrix row
使用 `projection_mode: overlay`、指定 stable IDs，並記錄 transform、fallback 與獨立
fingerprint 時，才允許 Cursor-specific copy。如此 shared portable skills 只有一個
更新／rollback owner，而 Cursor-native files 由另一個 owner 獨立管理。

project-local `.agents/skills` 相容投影是同一份 canonical selection 的 generated
adapter。不帶參數的 wrapper 保留 checkout 內的 compatibility tree；external project
路徑則在同一個 receipt-owned root 產生 Codex/Cursor directory-shaped
`<name>/SKILL.md` 與 Antigravity direct `<name>.md` adapter。唯一 lifecycle receipt
是 `.agents/.dhpk-installed.json`；選取 Claude 時，會在
`.claude/skills/<name>` 建立指向 generated artifact 的 symlink discovery adapter；
但已啟用的官方 `dhpk@dhpk` plugin 已提供的 Skill Identity 仍保留選取，不再發佈
project binding（[ADR-0039](adr/0039-claude-plugin-provision-gates-project-bindings.md)）。
AGY adapter 預設是 self-contained；只有通過 consumer probe 才能使用 sibling package
reference。它不會把 canonical skill 改成新 owner，也不會把 `.agents/agents` 或
`.agents/rules` 宣稱為官方路徑；Codex、Cursor、AGY 的 agent/rule projection 仍保留
各自文件定義的 platform-native 位置。

## Claude publication 與來源 ownership

Source checkout 是 authoring tree；`scripts/ci/gen-claude-manifest.js` 從 inventory
產生註冊的 skill roots，這些 roots 不代表安裝後的 discovery catalog。主
`dhpk@dhpk` marketplace 項目指向 Full Plugin `dist/claude-marketplace/package`，`dhpk-stacks@dhpk`
項目指向 `dist/claude-marketplace/stacks-package`，兩者皆由
`scripts/ci/gen-claude-marketplace-package.js` 依 shared catalog 產生。套件只含
skill 與 agent，沒有 `commands/` 目錄；以 `/dhpk:<skill-name>` 呼叫 skill。
技術棧 skill 與模組位於 `dhpk-stacks`。

純指引的 Directory Plugin（`dhpk-lite`）位於 `dist/claude-directory/package`，由 Full Plugin
確定性衍生，不含 `hooks/`、`scripts/`、`manifests/`、`userConfig`、`agents/INDEX.md` 或外部 CLI
agent（每個 catalog skill，加上不需外部 CLI 的 agents）。6 個 script-backed skill 透過
`references/manual-procedure.md`（`mode: manual`）執行，巢狀 Specialist Reference 入口檔正規化為
不含 frontmatter 的 `REFERENCE.md`，`skill-next-map.json` 移到套件根目錄。以
`/dhpk-lite:<skill-name>` 呼叫 Directory Plugin skill。請勿在同一個 session 同時啟用 `dhpk` 與 `dhpk-lite`。

Catalog 擁有 common 公開入口、folded branches/references 與必要 Host support。
Canonical 總數、實體目錄數量與原生 discovery 是不同 scope，不能互相當成證據。
請參閱 [catalog 契約](./contracts/marketplace-catalog.md) 與
[安裝指南](./platform-installation.zh-TW.md)。Claude manifest 註冊 directory root，
不是逐 skill allowlist；`modules` 設定只控制 runtime activation。

Retirement row 留在診斷 ledger，不會安裝為 alias；請參閱
[retirement 指引](./skill-platform-migration.zh-TW.md#alias-free-retirement-ledger-0470)。

## Two-stage deprecation

第一階段在 inventory 將 lifecycle 設為 `deprecated`，並填入 `since`、
`compatibilityWindowEnds` 與 `migrationNote`。Canonical package 在相容期間保留。
第二階段只有在 window 結束且 reference scan 確認無使用者後，才能由後續受審查
變更刪除 source。Validator 不會自動依日期刪除任何內容。

### Never-activated 豁免

從未在任何 published surface 啟用過的 package 可以跳過上述兩階段，於單一受審查
變更中直接移除。必須同時滿足三個條件：

- 出貨的 hook manifest（`hooks/hooks.json`）沒有為它註冊任何 runtime hook，
- 預設為關閉出貨，且
- 啟用需要有文件記載的手動 consumer 步驟。

申請豁免的變更必須記錄兩項證據：通過的 repository reference scan，以及說明本次
刪除會遺留哪些本機使用者資料的 migration note。若 hook manifest 有註冊該 package，
或它預設為啟用，則不符合豁免資格，仍適用上述兩階段流程。

與相容期一樣，這是人工審查閘門；CI 不會驗證這三個前置條件。

## Common 選取與歷史 receipt 相容性

`manifests/install-profiles.json` 擁有內部 `common` 集合。主 publication 使用現有
shared catalog 與 marketplace identity，不建立另一個 common variant。公開
`--profile` 旗標及 tracked minimal/full/compat-v1 artifacts 已退休。指定 `--out`
的 standalone generation、既有 validated skill overlays 與 module presets 保留。

歷史 named-profile receipt 的 read、plan、uninstall、recovery 保留精確 stored IDs，
包含已退休入口；update 在任何 filesystem mutation 前 `BLOCKED`。未標註舊 receipt
維持既有 structural migration 路徑；current receipt 保留普通 update。不新增 generic
live migration writer。

Receipt 保留 selection identity、owned roots、fingerprints 與 Host support metadata。
Structural、installation、選用 budget research 與 native runtime evidence 分開記錄。
只有對應 integration 改動或明確請求才執行 native／model／GUI 觀察；未執行或無法
執行維持 non-pass。詳細安裝與 recovery 流程集中於
[安裝指南](./platform-installation.zh-TW.md)。

## Claude userConfig metadata candidate 與 rollback

`scripts/ci/gen-claude-user-config.js` 從
`manifests/claude-user-config-metadata.json` 產生精簡描述。它保留已
characterize 的 key、type、default、validation 相關欄位、alias 與 module 行為；
對 active manifest 唯一改動的只有描述文字。詳細說明仍留在每個精簡 pointer
所指向的 canonical 文件與 skill。

在 focused contract、pointer、schema、behavior、deterministic-generation 與
consumer gate 全部通過之前，已提交的 `.claude-plugin/plugin.json` 仍是 legacy
rollback 路徑。要檢視 candidate 而不啟用它：

```bash
node scripts/ci/gen-claude-user-config.js
node scripts/ci/gen-claude-user-config.js --check
```

啟用必須明確設定 `DHPK_ENABLE_COMPACT_USER_CONFIG=1`；rollback 使用 `--rollback`
與 rollback snapshot `manifests/claude-user-config-legacy.json`
（version 0.43.0）。
`claude-user-config` 類別與 skill discovery、profile bundle、agent、command 及
runtime activation 分開量測；byte／word／token 的縮減只是 structural metadata
evidence。Claude probe 使用 `claude plugin list --json`，將適用且已啟用的
`dhpk@dhpk` 紀錄綁定到產生的 manifest fingerprint；無法綁定時維持非 PASS
並附 resume 指令。probe 讀取各安裝位置的 `.claude-plugin/plugin.json`，優先
使用已宣告的 `readFromFolder`，否則使用 `installPath`。相同 root 的重複紀錄
只讀取一次；每個不同且適用的 root 都必須吻合。`PASS` 僅表示已安裝 manifest
的綁定，不宣稱任何實際的 context 縮減。inventory 欄位依據
[Claude plugin CLI reference](https://code.claude.com/docs/en/plugins/cli-reference#json-output)。

## Codex project sync

支援的 Codex consumer 路徑是：

```bash
bash /path/to/dhpk/scripts/hooks/install-codex-skills.sh
```

已安裝的 Claude plugin 不含 `codex/`；sync 需使用 repository checkout。

目前 `codex/skills/` 有指向 canonical `skills/` 的相對 symlink（皆為可呼叫 skill；內部 `cli-transport` 與
`cli-dispatch-context` runtime 已於 0.66.2 退役）。專案同步可
選預設 symlink 或 `--copy` 實體檔，並以 schema-v3 receipt 管理 `--update`、
`--migrate` 與 `--uninstall`。`--force` 只略過 project-root heuristic，不會繞過
ownership 或 filesystem safety。完整操作見
[`basic-operations.zh-TW.md`](./basic-operations.zh-TW.md#同步-codex-cli-內容)。

## Codex native plugin package

Native marketplace artifact 位於 `plugins/dhpk/`，由
`bin/dhpk distribution codex-native generate` 從 inventory 的明確 `codex-native`
surface 產生。它就是 Public Plugin tree：skill、`plugin.json` 與
`.codex-plugin/plugin.json` 的位元組與 OpenAI submission ZIP 相同
（兩者都由 `scripts/lib/public-plugin-tree.js` 建置），沒有 Host-only skill，也不含
hook。只有 `provenance.json`、`fingerprints.json` 與 README 是 native package
額外加入。所有 skill 檔都是追蹤中的實體檔，零 symlink；
`.codex-plugin/plugin.json` 的 `skills` 解析到這份 physical tree。

三個獨立 release gate 分別驗證：

1. **SOURCE**：inventory 與 canonical source。
2. **PACKAGE**：tracked artifact layout、版本、provenance、fingerprint 與 deterministic drift。
3. **CONSUMER**：用真實 Codex CLI 安裝 tracked artifact，刪除 source checkout，再確認 cache 內每個 skill 仍是可發現的實體檔。

[Issue #88](https://github.com/hmj1026/dhpk/issues/88) 的 symlink-mirror 與 parent-relative
escape 失效模式目前已在正式 manifest/package 上通過結構與 consumer 驗證。不過這
只是畢業的必要證據，不會自動改變支援等級；Codex marketplace 仍為
**experimental**，直到另有獨立核准的 graduation decision。`codex-sync` 是正式工作
支援且 canonical 的日常路徑；`codex-native` 只能在沒有 project-local projection 的
disposable isolated `CODEX_HOME` 測試。兩者雖分開發布與取得，runtime activation
仍互斥。

Artifact integrity 與 runtime activation 是兩個獨立判定。相同 fingerprint 加上有效
provenance 可讓 release integrity matrix 回傳 `PASS`；project 與 native surface
若有相同的 invokable public name，只有在 native Codex plugin（`dhpk@dhpk`）
確實已啟用時，`check-codex-discovery` 才會以
`reasonCode: DUPLICATE_CODEX_PROVIDER` 回傳 runtime `BLOCKED`，即使 fingerprint
相同也一樣——單純在 `--native-root` 底下存在 package/artifact，不會被當成
已啟用的 runtime provider。受影響名稱列在 `duplicateInvokableNames`；重疊但
未啟用的名稱則另外列在 `inactiveDuplicateInvokableNames`，不會擋下；
precedence 不能將這類 runtime 重疊降為 `WARN` 或 `PASS`。

可執行的 duplicate-discovery 檢查與唯讀處理步驟，請以平台安裝 SSOT 的
[檢查 Codex 重複 discovery](./platform-installation.zh-TW.md#檢查-codex-重複-discovery)
為準。

## 維護與驗證

只編輯 canonical `skills/<public-name>/` 與 inventory，不直接手改 module/Codex symlink
projection 或 native package。Native package 必須重新產生並與 source 一起提交：

```bash
bin/dhpk distribution codex-native generate --output plugins/dhpk --version=<version> --json
node scripts/ci/validate-distribution.js
node scripts/ci/validate-openai-metadata.js
bin/dhpk distribution codex-native verify --json
node tests/run-all.js
```

淺層 checkout 缺少 `verify` 所需的 provenance 歷史時，指令回報 `BLOCKED`，退出碼為 1。
執行 `git fetch --unshallow` 取得歷史後再驗證。

完整 deprecation schema、fingerprint/provenance、duplicate-surface matrix 與 release
gate 細節以 [英文 canonical 文件](./distribution-surfaces.md) 為工程 SSOT。
