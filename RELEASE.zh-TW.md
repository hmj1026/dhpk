# Release 流程

> **語言**：[English](./RELEASE.md) · **繁體中文**

## 驗收適用性

三段 release proof、immutable tag 與人工 merge/publication 邊界維持不變。目前
SOURCE、PACKAGE 與適用的 CONSUMER 證據可以建立 readiness，但不宣稱所有 native
Host workflow 都已執行。必要證據缺少、不可用或失敗時仍不是通過；排除的 runtime
研究保留真實狀態。

本文件是 dhpk maintainer 的繁中 release 契約。欄位、script 參數與 failure handling
以 [英文版本](./RELEASE.md) 為工程 SSOT；本頁完整覆蓋分支、changelog、package、
consumer gate、發布與 rollback 流程。

Issue #534 breaking default transition 的 release evidence 必須涵蓋
`scripts/install.sh`。Codex、Cursor 與 AGY 的 installer script 已刪除（ADR-0045）；
native 途徑的證據取代它們。發布後的 clean-install default 是精確四項的
minimal profile。每個 consumer 應記錄為 `PASS`、`NOT_RUN`、
`UNAVAILABLE` 或 `BLOCKED`；generic `dhpk-install` 寫入為
`NOT_IMPLEMENTED`。Known limitation：static package validation 無法證明
runtime discovery。Rollback 恢復 previous receipt 綁定或 version-pinned
package，不會恢復 retired alias。

## 契約用語

- **Supported**：Claude marketplace。Codex 以
  [native 途徑](./docs/platform-installation.zh-TW.md#native-codex)從已提交的
  `dist/plugin/` 安裝；project sync 已移除（ADR-0045）。
- **Development-only**：`claude --plugin-dir`，不可當作發布驗證。
- **Experimental**：Codex native marketplace；通過 gate 不會自動 graduation。
- **Experimental**：AGY native plugin；package/discovery 證據與 runtime 支援分開判定。

Release evidence 必須來自 immutable version/tag、CI run、GitHub Release 與實際
consumer gate；working tree 或本機 live reload 只能作為開發證據。

## 分支規則

1. 直接在最新、乾淨的 `develop` 準備 release；preparation script 會拒絕其他分支。
2. 從準備完成的 `develop` 建立以 `main` 為 base 的 release PR。
3. 不直接在 `main` 開發，也不在 tag 後修改已發布 artifact。
4. PR 合併到 `main` 後建立 tag。Release 成功後，CI 先確認 `develop` 沒有在
   release PR 後前進，再確認 tree 與 `main` 相同，最後以
   `--force-with-lease` 把 `develop` 對齊到 `main`；任一步失敗都保留兩個 ref，
   交由 recovery PR 處理。

Release PR 必須使用 GitHub 的 **Create a merge commit** 合併方式；不可使用
squash merge 或 rebase。Generated package provenance 必須保留 release candidate
commit 的 ancestry；publish runner 會確認 GitHub `mergeCommit.oid` 等於抓下來的
`main` HEAD、該 commit 有兩個 parent，並在建立 immutable tag 前重新執行 PACKAGE gate。

## Release commit 的三次 proof 模型

同一個 release commit 刻意由三個不同 authority 驗證
（[ADR-0021](docs/adr/0021-three-proof-release-model.md)）：

1. **Pull-request CI**：release PR merge 前驗證。
2. **Local pre-tag gate**：merge 後、immutable tag 建立前驗證。
3. **Tag-triggered Release job**：在 immutable tag 上執行，產生 publication
   provenance。

Release PR 上的 `release-rehearsal` CI job 不是第四次 proof。它提前執行 tag job
本身的驗證腳本與 consumer gate，讓過去要等 immutable tag 建立後才會出現的失敗，在
merge 前就浮現。

Tag job 不會對同一個 tree 重跑已通過的測試。`scripts/release/full-suite-evidence.js`
判斷 release PR 的 Full-Suite Evidence 是否涵蓋被 tag 的 commit；不涵蓋時會回報
一個具名原因，Release workflow 改以 shard 執行測試
（[ADR-0056](docs/adr/0056-accept-the-release-pr-full-suite-evidence-at-the-tag.md)）。

最終模型會移除 `develop` 與 `main` push runs；其理由記錄於
[ADR-0021](docs/adr/0021-three-proof-release-model.md)。在分階段 rollout 期間，
會先確認 repository 的 `main` ruleset（要求 pull-request check）有效，再由後續
CI trigger change 移除 `push:` trigger。Local gate 仍是必要 checkpoint，PR 仍由
人員合併。「Auto-tagging」是指由 `main` push 無人值守地建立 tag；人工執行的
publish runner 只有在 gate 通過後才會建立 tag。

## Release-note fragments

一般 feature/fix PR 在 `changelog.d/` 加入 fragment：

```text
scope: <area>
note: <user-visible change>
```

使用 `node scripts/ci/validate-changelog-fragments.js --diff-base develop`
驗證。Release preparation 會把 fragment 編入 `CHANGELOG.md`；不可手動遺漏或重複。

Release PR（`develop` → `main`）是唯一沒有 pending fragment 的情況。為了避免
豁免被濫用，必須同時滿足三個條件：

0. PR 的 **base ref 是 `main`**（CI 由 pull-request event 提供 `--base-ref "$BASE_REF"`，為信任邊界）。
1. diff **新增**了一個先前不存在於 diff base 的 `## X.Y.Z ...` heading。
2. 該 `X.Y.Z` 與 `HEAD` 的 `.claude-plugin/plugin.json` 版本一致。

缺少 `--base-ref`、非 release base 或無法讀取 manifest 時，一律 fail closed 維持一般 fragment 要求。

## 準備 release candidate

在乾淨的 `develop` 上執行 preparation script。它會更新所有版本 SSOT、產生
changelog，並重新產生 `prepare-release.js paths` 列出的 `dir` package
（`dist/claude-marketplace/package/`、`dist/claude-marketplace/stacks-package/`、
`dist/claude-directory/package/`，以及 Portable Core 的 `dist/plugin/` 與 `dist/stacks/`）：

```bash
node scripts/release/prepare-release.js write \
  --version <X.Y.Z> --date YYYY-MM-DD --summary "One-line release summary"
```

版本一致的範圍由 `scripts/lib/release-parity.js` 管理，可用下列指令列出完整的
release scope：

```bash
node scripts/release/prepare-release.js paths
```

每一行是下列三種之一：

- `file <path>`：逐欄修改的 manifest、`CHANGELOG.md` heading、帶版本 pin 的安裝文件
- `dir <prefix>`：整包重新產生的 `dist/claude-marketplace/package/`、`dist/claude-marketplace/stacks-package/`、`dist/claude-directory/package/`，以及 Portable Core `dist/plugin/` 與 `dist/stacks/`
- `deleted changelog.d/`：已編入 CHANGELOG 的 fragment

一次標準 bump 大約改動二十多個檔案。所有 manifest 必須是同一個 SemVer 版本，tag 格式固定為
`vX.Y.Z`；無關的 source 變更不屬於 release preparation，runner 會拒絕它們。
Canonical skill 請修改 `skills/<public-name>/`（含無前綴通用家族與 `dhpk-*`）。Module/Codex projection 是 symlink，
native package 是 generated physical artifact，不可各自手改。

## 必跑驗證

建立 release PR 前只需確認 parity：

```bash
node scripts/release/prepare-release.js check --version X.Y.Z
```

這裡不在本地跑全套測試。它不屬於三次 proof：release PR CI 在 merge 前會跑，
publish runner 的 pre-tag gate 只在該證據未被接受時才會跑。需要時，可以在乾淨的 checkout 上用
`bash scripts/release/release-verify.sh --mode dry-run --out-dir <dir>` 預先演練
tag 才會執行的路徑。本地 harness preflight 遇到下列情況會回報 `BLOCKED`：

- worktree 不乾淨
- 已安裝的 runtime 沒有 session（例如 agy CLI）

建立 PR 時可以不列檔案：runner 會依 `prepare-release.js paths` 只 stage 有變更的
路徑，並拒絕範圍以外的變更：

```bash
bash skills/release-creator/scripts/release-runner.sh \
  prepare X.Y.Z develop main v release.yml
```

dhpk 自己發版時請使用 repo 內的 runner。早於此變更的已安裝 plugin 副本仍要求明確列出
檔案；若必須使用它，請傳入 `prepare-release.js paths` 範圍內有變更的路徑。

Runner 會把 `CHANGELOG.md` 中已提升的版本段落寫入 PR body。請保留該內容：修改
標題或 body 會重新啟動 release PR 的 CI。

Runner 會在任何檢查執行前，直接把 bump commit 推到 `develop`，因此 GitHub 會回報
`Bypassed rule violations`。這是 `develop` ruleset 唯一接受的 bypass，需要
repository admin 憑證，且只涵蓋 release bump commit；同一個 SHA 必須在合併前通過
release PR 的 `Validate harness assets`。其他變更一律經由 pull request 進入
`develop`。

Release PR 必須通過 `validate`、`release-rehearsal` 與 Markdown `lint` job。
`release-rehearsal` 只在 base 為 `main` 的 PR 上執行，依序做兩件事：

- 以 dry-run 模式執行 tag job 使用的同一支 `release-verify.sh`，包含獨立的
  publication-bundle verifier
- 對本地 checkout 執行 consumer gate

它不會建立 tag，也不會發布。Tag workflow 不取代 pull-request 驗證。

Skill platform 的預期 topology：68 個 canonical package、39 個 Agent Plugin
與 AGY surface 項目、4-entry Cursor-native overlay、37 個 module projection、32 個
Codex 專案項目（30 個可呼叫 skill 加上內部 transport 與 dispatch-context runtime，
tracked native package 內有 19 個實體項目，零 symlink）。Alias-free rows 保留在
`retired_skills` ledger 中，不進入 discovery。Module/Codex project projection 使用相對 symlink，
native package 零 symlink。

Release gate 分三層：

1. **SOURCE**：inventory、canonical source、metadata 與版本一致。
2. **PACKAGE**：驗證 generated package 結構與 provenance。
3. **CONSUMER**：用真實 Codex CLI 安裝 exact tracked artifact，刪除 source checkout，
   再確認 installed cache 仍包含全部 physical skill。

若環境沒有 Codex CLI，CONSUMER gate 必須回報 `UNAVAILABLE`，不能假裝 `PASS`；這
不會讓 supported Claude gate 失敗，但 release evidence 必須保留狀態。

## Review 與發布

1. 對 release diff 執行 code、doc、security 與 release parity review。
2. 確認 generated artifact 與 source 同一個 commit，worktree clean。
3. Push `develop`，建立以 `main` 為 base 的 release PR。
4. 在人工 merge gate 選擇 **Create a merge commit**；不可 squash/rebase。
5. 合併 PR 後由 runner 自動執行 `node scripts/release/publish-gate.js --version X.Y.Z`，
   確認 SOURCE 與 PACKAGE 都 PASS；可先手動執行作為診斷，但不能取代 runner。
   SOURCE gate 會依平台選擇執行 adapter：CI 與 Linux 維持
   `DHPK_BOUNDED_REQUIRE_CGROUP=1` 的 systemd cgroup 強隔離；本機 macOS 使用
   明確標記為 `local-portable` 的 Node heap + process-group wall-time fallback，並
   清除 bounded-runner 控制環境變數。這個本機 PASS 不宣稱完整 descendant memory
   containment，tag 觸發的 Linux Release workflow 仍是正式強隔離驗證。
   SOURCE stage 會記錄 `toolchain`：step 從 gate PATH 解析到的 `python3`、
   `node`、`bash` 與版本；同一個 gate 在不同 shell 結果不同時，先比對此欄位。
   要以 gate 完全相同的條件（worker 數與平台 adapter）只重跑 repository tests，
   使用 `npm run test:gate`。
   發布測試預設時限為 1200 秒，失敗日誌會記錄測試進度。診斷時可設定
   `TIMEOUT_SECONDS` 調整時限。
6. runner 會再確認 merged PR SHA、`main` HEAD 與雙親 merge topology，並在合併後
   的 `main` 驗證 SOURCE + PACKAGE（包含 provenance）；通過後才建立 annotated semver tag。
7. Push tag，等待 release workflow 與 GitHub Release 完成。Release workflow 會再次執行
   `scripts/ci/verify-release-parity.js` 與 `scripts/release/extract-notes.sh`，不附上任何
   套件封存檔。除非 `manifests/native-route-evidence.json` 對 `codex`、`agy` 與 `grok`
   都記錄 `PASS`，否則 `release-verify.sh` 會失敗；它也執行
   `node scripts/build/build.js --check`。紀錄日期超過 30 天也會失敗；請對被指名的
   Host 執行 `node scripts/maintainer/native-route-probe.js --host <host> --write`，
   並在發布前提交新紀錄。在 release PR 之前執行 `node scripts/maintainer/doc-journeys.js`：
   它在用完即丟的 home 中，以真正的 `claude`、`codex`、`agy` 與 `grok` client 執行指南中的更新、
   移除與安裝腳本指令，需要網路，不需要登入。每個 `FAIL` 都要修正；若印出的 client 輸出顯示是網路錯誤，
   則重跑。`UNAVAILABLE`（exit status 2）
   不算證明：請安裝該 client，或在網路正常時重跑。CI 不執行它。發布後的 consumer job 讀取 tag commit 上已提交的
   套件。CI 以真正的 `claude` 與 `agy` client 驗證該套件。最後附有
   `dhpk-agent-<version>.tar.gz`、`dhpk-cursor-<version>.tar.gz` 與
   `dhpk-agy-<version>.tar.gz` 封存檔的版本是 **0.105.0**；不要更動較早版本的資產。
   GitHub API 錯誤中斷監看時，runner 會繼續監看。
   若 runner 回報結果未知，tag 已經推送，不可再次執行 publish；請觀察該 run 到結束，
   確認完成條件後切回 `develop`。若 `publish` 失敗，不可手動建立 GitHub Release。
8. 驗證 marketplace metadata、下載內容與 tag SHA 一致。
9. Release 成功後，先確認 `origin/develop` 仍等於 merged release PR head，再確認
   tree 與 `origin/main` 相同，最後由 `sync-develop` 使用
   `--force-with-lease` 將 develop ref 對齊 main。任一步失敗都保留兩個 ref，
   不可 force-push；recovery 見英文 [RELEASE.md](./RELEASE.md)。

不得在 CI 尚未完成時把 release 宣告為成功，也不得把本機生成結果當作 published
consumer proof。

## 完成與 recovery

發布完成必須滿足並記錄：

- Version 與 tag。
- Tag/merge commit SHA。
- CI run 與 GitHub Release URL。
- Claude supported gate 結果。
- Codex native 途徑的結果。
- `consumer-verify` 必須回報 **`COMPLETE`**（`PUBLISHED_PENDING` 是非阻擋的證據收集 job，不等於發布完成；`PUBLISHED_UNHEALTHY`/`BLOCKED` 則須診斷）。
- `release-check` job 在 tag commit 通過後，`sync-develop` 才會依 `DHPK_RELEASE_EXPECTED_DEVELOP_SHA` 與 tree 相等檢查，使用 `--force-with-lease` 將 `develop` 對齊 `main`（絕不使用裸 `--force` 或 `-f`）。

若 `sync-develop` 因 tree 差異失敗，手動復原步驟如下（保留兩邊 branch，絕不 `reset --hard`）：

1. 從 `develop` 建立復原分支：`git checkout -b recovery/back-merge-vX.Y.Z develop`
2. 合併 `main`：`git merge --no-ff main`
3. 解決衝突並執行標準測試：`node tests/run-all.js`
4. 發 PR 到 `develop` 並走正常人工審查合併。

若已發布版本有問題，不修改 tag 內容。建立新的 patch/hotfix release。Consumer
rollback 代表重新安裝先前 known-good immutable version，並啟動新 session。

## Consumer update boundary

發布不會自動更新已安裝 consumer：

- Claude consumer 執行 `claude plugin update dhpk@dhpk`，必要時依 version pin
  uninstall/reinstall，然後啟動新 session。
- Codex consumer 以
  [native 途徑](./docs/platform-installation.zh-TW.md#native-codex)更新，並以
  `node scripts/maintainer/native-route-probe.js --host codex` 驗證及記錄結果。
- Codex marketplace 仍為 Experimental。
- `claude --plugin-dir` 仍為 Development-only。

完整 skill 名稱、receipt 與 rollback 說明見
[`docs/skill-platform-migration.zh-TW.md`](./docs/skill-platform-migration.zh-TW.md)。

## 非目標

此契約不自動 merge PR、不自動更新 consumer、不新增 distribution surface，也不承諾
adapter platform 的 native parity。
