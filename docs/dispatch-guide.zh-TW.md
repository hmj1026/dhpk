# 派發指南

> **語言**：[English](./dispatch-guide.md) · **繁體中文**

派發（dispatch）是指主 session 把一件範圍明確的工作，交給擁有獨立 context 的子代理。本指南說明在 dhpk 如何使用派發，以及它為什麼這樣設計。所有設定與預設值見[設定參考](./configuration.zh-TW.md#provider-neutral-派發設定)。

## 先看這裡

| 你想做的事 | 做法 |
| --- | --- |
| 把一件已確認的工作從頭做到完 | `/dhpk:flow-drive "<工作>"`，它會自己選角色 |
| 指定某個角色 | 直接說出名稱：「派發 `dhpk:deep-reasoner` 找出總額錯誤的原因」 |
| 讓另一家廠商的 CLI 寫程式 | 說出 CLI 角色與 CLI：「用 codex 派發 `dhpk:cli-worker` 做……」 |
| 用 Codex CLI 取得程式審查的第二意見 | `/dhpk:change-verdict --mode code --second-opinion=codex-exec` |
| 不知道該選哪個 | `/dhpk:flow-guide` |

你不必選模型，每個角色都有預設值。上面的指令是 Claude Code 的寫法；在 Codex 中，請用 `$flow-drive`、`$change-verdict` 與 `$flow-guide` 呼叫 skill。

## 兩種派發

| | 原生角色 | CLI 角色 |
| --- | --- | --- |
| 例子 | `fast-worker`、`code-reviewer`、`deep-reasoner` | `cli-worker`、`cli-reasoner`；`cli-reviewer` 供內部使用 |
| 誰做事 | 你所用客戶端的子代理 | 另一個程式（`codex`、`agy` 或 `grok`），由一個低 effort 的子代理啟動 |
| 模型 | 你的客戶端提供的模型 | 另一個 CLI 的模型，使用它自己的帳號與額度 |
| 前置需求 | 無 | 該 CLI 已安裝並登入 |
| 工作證據 | 報告與 diff | 同左，再加上該次 CLI 執行的 receipt |

沒有特別理由就用原生角色。適合用 CLI 角色的理由有：需要另一家廠商的第二意見、額度快用完，或需要你的客戶端沒有的模型。

## 選擇角色

| 工作 | 角色 | 是否寫檔 |
| --- | --- | --- |
| 搜尋程式、讀 log、查狀態 | `Explore` | 否 |
| 查函式庫文件 | `docs-lookup` | 否 |
| 動工前決定模組邊界或介面契約 | `architect` | 否 |
| 動工中找出尚未證實的根因 | `deep-reasoner` | 否 |
| 選測試接縫並寫出第一個失敗測試 | `tdd-guide` | 是 |
| 實作已定案的規格 | `fast-worker` | 是 |
| 在指定檔案中替換指定文字 | `quick-worker` | 是 |
| 依已確認的來源寫文件 | `docs-writer` | 是 |
| 審查完成的變更 | `code-reviewer`，以及各自領域的 `security-reviewer`、`database-reviewer` 等 | 否 |
| 用一個情境探測執行中的系統 | `smoke-tester` | 否 |
| 執行一批手動測試案例 | `qa-executor` | 只寫自己的結果檔 |

完整名冊見 [`agents/INDEX.md`](../agents/INDEX.md)。很小的修改不需要派發，主 session 直接改即可。

有兩組角色容易混淆：

- **`architect` 或 `deep-reasoner`：** 結構還沒決定時用 `architect`；東西壞了而原因尚未證實時用 `deep-reasoner`。
- **`fast-worker` 或 `quick-worker`：** `quick-worker` 只對不需判斷的修改嘗試一次，一有疑問就以 `RESULT: BLOCKED` 停下，工作轉給 `fast-worker`。

## 寫出子代理做得完的任務

子代理看不到你的對話，它需要的一切都必須寫在任務裡：

```text
派發 dhpk:fast-worker。
目標：收據總額要包含服務費。
檔案：src/receipt.js、tests/receipt.test.js。不要改其他檔案。
已定案：加總後才四捨五入，不是每一行各自四捨五入。
驗證：node tests/receipt.test.js
```

- **目標：** 一個結果。
- **檔案：** 確切路徑，這就是寫入範圍。
- **已定案的決定：** worker 不必再決定的事。
- **驗證：** 一個指令。沒有它，「完成」只是一種說法。

若原因或設計還沒確定，先派唯讀角色，再把它的結論交給負責寫的角色。完整的任務格式見 [prompt 範本](./subagent-prompt-template.md)。

## 使用 CLI 角色

### 1. 準備 CLI

安裝 `codex`、`agy` 或 `grok`（Grok Build），並在終端機登入一次。用 `--version` 檢查，例如 `codex --version`。transport 另外需要 `/usr/bin/python3`。

- **登入：** CLI 只會收到 `PATH` 與 `HOME`，而 `grok` 收到的是空的 home 加上它自己的登入資料。請使用它自己的登入方式。環境變數中的 API key、`CODEX_HOME` 與 proxy 設定不會傳給它。
- **程式：** 必須是實際的程式，不能是版本管理器的 shim。以 npm 安裝的 Codex 還需要 `/usr/bin/node`；沒有的話，請改用 standalone 版的 Codex。

### 2. 選擇模型

把 target 寫在專案的 `.claude/settings.local.json`；若要套用到所有專案，寫在 `~/.claude/settings.json`：

```json
{
  "pluginConfigs": {
    "dhpk@dhpk": {
      "options": {
        "worker_target": "codex/gpt-6-luna:high",
        "reviewer_target": "codex/gpt-6.1-sol:high",
        "codex_timeout_secs": "900"
      }
    }
  }
}
```

target 的格式是 `agent/model[:effort]`，只寫模型名稱會被拒絕。

- **Codex 沒有設定 target：** 使用你的 Codex CLI 的預設模型。
- **AGY 或 Grok 沒有設定 target：** 結果是 `BLOCKED`。它必須有模型，寫在設定或任務裡都可以。
- **Codex 的 effort：** 可用 `low`、`medium`、`high`、`xhigh` 或 `max`，模型必須有列出該值。
- **Grok：** 請寫 `grok/grok-4.7:high`。effort 可用 `low`、`medium`、`high` 或 `xhigh`。在報告中，`grok` 的 Target Agent 是 `cursor`。
- **AGY 的 effort 寫在模型名稱裡：** 請寫 `agy/gemini-4-neon-high`。也接受 `:high`；其他 effort 會是 `BLOCKED`。
- **一個 Role 只有一個 target：** `worker_target` 只能放一個 agent。放了 Codex 的 target 時，用 `agy` 或 `grok` 執行 `cli-worker` 的模型要寫在任務裡。

target 指向另一個 CLI，就代表你決定把這類工作交給它。只有在所有專案都適用時，才寫進 `~/.claude/settings.json`。

在 dhpk 的 checkout 中，可以不啟動模型就檢查 target：

```bash
DHPK_HOST=claude-code node scripts/fast-worker-selector.js --target codex/gpt-6-luna:high
```

`selected_agent` 是會執行工作的角色。這裡的 `AVAILABLE` 只表示找到了程式，不能證明已登入或有權使用該模型。

### 3. 派發

```text
用 codex 派發 dhpk:cli-worker。
目標：把 src/receipt.js 與其測試中的 getTotal 改名為 getReceiptTotal。
檔案：src/receipt.js、tests/receipt.test.js。
驗證：node tests/receipt.test.js
```

`cli-worker` 執行任務指名的 CLI：`codex`、`agy` 或 `grok`。沒有指名時結果是 `BLOCKED`，它不會自己選。舊名稱 `codex-worker` 與 `agy-worker` 是它的已棄用別名，各自固定使用自己的 CLI。

困難的診斷請用 codex 或 grok 派發 `dhpk:cli-reasoner`，它在唯讀 sandbox 中執行。`agy` 沒有能強制唯讀的選項，所以這個角色不接受它。`codex-reasoner` 與 `codex-reviewer` 是 `cli-reasoner` 與 `cli-reviewer` 的已棄用別名。

### 4. 時間上限

Codex 與 Grok 角色預設 360 秒，可用 `codex_timeout_secs`、`grok_timeout_secs` 或角色專屬的 key（例如 `codex_worker_timeout_secs`）調整，`0` 表示不限時。AGY 為 300 秒，任務可以縮短但不能延長，這兩個共用 key 對它無效。超過上限的執行以 `TIMEOUT` 結束，而它在那之前做的修改可能還留在檔案裡，所以重試前先看 diff。

## 解讀結果

| 報告中的行 | 意思 | 你要做的事 |
| --- | --- | --- |
| `RESULT: DONE` | worker 說它做完了，而且驗證通過 | 看 diff，並執行驗證指令 |
| `RESULT: PARTIAL` | 完成了一部分 | 看哪些檔案已確認、哪些還沒做 |
| `RESULT: BLOCKED` | worker 停下來，沒有猜測 | 排除它指出的原因或回答問題，再重新派發 |

報告是一種說法，不是證明。有兩項檢查不依賴報告：diff，以及由你或主 session 重新執行的驗證指令。

CLI 角色還有第三項，就是工作目錄中的執行目錄：

```text
.claude/artifacts/cli-dispatch/<task-id>-<attempt-id>/
  prompt.txt     交給 CLI 的任務內容
  scope.json     它可以修改的檔案
  context.json   解析後的模型、effort、時間上限與角色
  receipt.json   執行如何結束
```

正常的 `receipt.json` 含有 `"status": "SUCCEEDED"` 與 `"exit_code": 0`。沒有 `receipt.json` 表示該次執行沒有正常結束。

下列訊息表示 CLI 角色結束了，但沒有 receipt 能對應到它：

```text
dhpk: dhpk:cli-worker (<id>) ended with no CLI receipt of its own (…); do not take its result as a verified CLI run.
```

工作內容仍可能是對的，但請當成來源不明的成果：看 diff，並執行測試。

## 平行工作

- **原生唯讀角色**可以同時執行。同一個變更的所有 reviewer 請一起派發。
- **原生寫入角色**只有在沒有任何檔案同屬兩者時，才能同時執行。
- **唯讀的 CLI 執行**可以共用工作目錄。執行期間有檔案變動不會讓它失敗，receipt 會在 `unattributed_paths` 列出。
- **CLI 寫入執行**需要獨占工作目錄。transport 會比較整個目錄在執行前後的差異，因此同一目錄中的另一個 CLI 寫入執行、其他 agent 或你自己的修改，看起來都像範圍外寫入，該次執行會以 `FAILED` 結束。只有 `.claude/artifacts/sessions/`（hook 寫紀錄的位置）底下的變動只會列出，不會讓執行失敗。若該目錄本身是在執行期間才第一次建立，寫入執行仍會失敗，所以在新的 worktree 中要先建好它。同時有其他工作時，請給每個 CLI 寫入執行各自的 Git worktree，並在它結束前不要在裡面改檔。

## 運作原理

### 為什麼要派發

長對話的每一步，都會把整段內容再送給模型一次。一次讀了四十個檔案的搜尋，會讓後面的每一步都變大。子代理在自己的 context 裡讀那些檔案，只回傳簡短的結論。好處有三個：

- **專注：** 主 session 保留目標與決定，而不是檔案內容。
- **成本：** 簡單的工作用較小的模型。
- **獨立：** 沒有寫過這段程式的 reviewer，不會重複作者的假設。

派發也有代價：子代理一開始什麼都不知道，而且兩次交接都可能遺漏細節。所以 dhpk 不以檔案數量決定是否派發，而是在「由另一個負責者來做會更好」時才派發。

### 決定、分派、驗證

結果由主 session 負責。它決定哪些事已定案，給每個 writer 有限的範圍，再驗證結果。未解的問題先交給唯讀角色，writer 才開始動工，因為 writer 一旦得靠猜，做出來的變更之後就得有人收回。

### 模型如何決定

原生角色的模型與 effort 由角色檔案設定，派發時明確指定的 `model` 或 `effort` 優先。原則是從低階開始，出現具體的失敗才升級。在 `standard` 與 `strict` 的 hook profile 中，有一個 hook 會拒絕讓 `fast-worker`、`qa-executor` 等角色使用太小的模型，因為便宜但錯誤的判定，代價比省下的更高。各階層見 [`rules/model-economics.md`](../rules/model-economics.md)。

CLI 角色有兩個模型：一個是負責準備與檢查的子代理的模型，另一個是真正做事的 CLI 模型。`<role>_target` 設定的是後者。

### 一次 CLI 派發的過程

```text
主 session
  └─ dhpk:cli-worker            準備 prompt.txt 與 scope.json
       └─ launcher              讀取你的設定、檢查路徑、寫出 context.json（0600）
            └─ transport        啟動 CLI、限制時間、比較執行前後的檔案
                 └─ codex exec  實際做事
            receipt.json        由 transport 寫出，不是由模型寫出
       └─ 執行驗證指令並回報
```

- **context 在啟動前就固定。** 它記錄模型、角色、時間上限與 prompt 的雜湊值。wrapper 不從可能變動的環境變數取值，所以你看到的執行就是被核准的那一次。
- **角色限制 CLI 的權限。** reasoner 與 reviewer 在 Codex 與 Grok 中使用唯讀 sandbox，worker 則可以寫入工作區。
- **transport 會找出範圍外的寫入。** 它會回報，並讓寫入執行失敗，但不會還原那些修改。
- **Grok 有自己的限制。** 它的 sandbox 只在 Linux 與 macOS 有效，所以在其他系統上執行是 `BLOCKED`。sandbox 一律允許寫入 `/tmp`、`/var/tmp`、`~/.grok`，以及 macOS 上你的暫存目錄，所以工作目錄位於這些目錄之中或包含它們的唯讀執行也是 `BLOCKED`。在其他位置，唯讀執行不能寫入、新增、搬移或刪除檔案，但可以改變檔案的時間戳記或權限模式。工作目錄中有這種變動的檔案，receipt 會列在 `unattributed_paths`；目錄以外的檔案則不會列出。在你於 Grok 中信任的資料夾裡，repository 的 `.grok/` 中的 hook 與 MCP server 也會啟動，但受 sandbox 限制。
- **AGY 的限制較弱。** 它執行時關閉了權限詢問，也沒有 sandbox。檔案比對只看工作目錄，寫到電腦其他位置不會被發現，獨立的 worktree 也擋不住。只把你能接受這種風險的任務交給 AGY。

### 為什麼要檢查 receipt

CLI 角色的子代理本身也是模型。2026-12-28 在 Grok Build 的實測中，codex 角色看到小任務就自己做完，並回報 `DONE`。結果是對的，但那不是使用者指定的第二個模型做的。角色檔案裡的文字沒能阻止這件事，所以現在由 hook 檢查：

1. **開始時**，hook 記錄該 agent，並要求它用自己的 agent id 當 task id。這讓一個 agent 對應到一次 CLI 執行。
2. **執行中**，hook 拒絕該角色用檔案寫入工具修改 Git work tree，只開放 `.claude/artifacts/`，供它放 prompt 與 scope。
3. **結束時**，hook 尋找帶有該 task id 的 receipt：必須是成功的，但報告為 `RESULT: PARTIAL` 時任何狀態都可以。receipt 旁邊必須有同一次執行、內容相符的 `context.json` 才算數。找不到就擋下並說明該怎麼做，「缺少 receipt」與「CLI 仍在執行」各最多擋一次。之後 agent 可以結束，而你會看到前面那則訊息。

hook 不會一直擋，因為 hook 自己出錯時不能把 agent 困住。`RESULT: BLOCKED` 一律放行：「我無法執行 CLI」是正確的回答。

這項檢查有其限制。它看不到透過 shell 指令的寫入，也看不出 agent 在 CLI 成功執行之外自己做的修改。報告為 `RESULT: DONE` 時，它表示 CLI 執行過且成功；為 `PARTIAL` 時，只表示執行過。它從不表示變更正確，所以仍然需要看 diff 與跑測試。

### 為什麼不會悄悄換成別的 CLI

選定的 CLI 不存在或未登入時，角色回報 `BLOCKED`，不會自己動手做，也不會猜另一個模型。除非你把 `cross_provider` 設為 `true`，自動選擇 worker 時都留在你的客戶端內，因為換成另一個 CLI，代表把你的程式碼送到另一家廠商，並使用另一個帳號。把 `<role>_target` 指向另一個 CLI 也是這樣的選擇，`cross_provider` 不會阻擋它。

## 各客戶端的差異

| 客戶端 | 原生角色 | CLI 角色 | receipt 檢查 |
| --- | --- | --- | --- |
| Claude Code | 有 | `codex`、`agy` 與 `grok` | 有 |
| Grok Build | 有，使用該 session 的模型 | `codex` 與 `agy`；`grok` 會被拒絕，請用原生角色 | 有 |
| Codex | 有，需先執行 `$dhpk-setup` 安裝 subagents | 無，由原生角色完成工作 | 不需要 |
| AGY | plugin 載入的角色 | 沒有支援的途徑 | 無 |

在 Grok Build 中，用 `&` 或 `nohup` 啟動的行程，會在 shell 呼叫結束幾秒後被強制結束，CLI 因此中斷，也不會寫出 receipt。角色的契約要求改用 shell 工具的背景選項。

## 排除問題

| 現象 | 可能原因 | 處理方式 |
| --- | --- | --- |
| `launch-cli-dispatch: BLOCKED: settings file cannot be used` | 設定檔不是有效的 JSON | 修正檔案，dhpk 不會略過它 |
| `BLOCKED` 並指出已移除的 key | 使用了舊 key，例如 `codex_worker_model` | 改用[對照表](./configuration.zh-TW.md#0690-移除的設定)中的 key |
| `AGY model must resolve explicitly` | 用 `agy` 執行時沒有模型 | 把 `worker_target` 設為 `agy/…`，或在任務中指定模型 |
| receipt 狀態為 `FAILED`，且 `out_of_scope_paths` 是空的 | CLI 本身失敗：未登入、模型被拒或額度用完。receipt 不保留它的訊息 | 在該次執行的輸出中，查看遮蔽後的 CLI 錯誤訊息結尾 |
| receipt 狀態為 `TIMEOUT` | 任務超過時間上限 | 看 diff，拆小任務，或提高 `codex_timeout_secs` 或 `grok_timeout_secs`（AGY 不適用） |
| receipt 狀態為 `FAILED`，且 `out_of_scope_paths` 不是空的 | 寫入執行期間有範圍外的檔案變動，可能來自 CLI 或其他來源 | 查看列出的路徑，把檔案加入任務，或使用獨立的 worktree |
| 「ended with no CLI receipt of its own」 | agent 沒有使用 CLI，或沒有回報 receipt 路徑 | 看 diff 並跑測試；若需要另一個模型的成果，重新派發 |
| 「changes files only through its CLI launcher」 | CLI 角色想自己改檔案 | 不用處理，該角色必須透過 CLI 修改 |
| 派發使用的模型與預期不同 | 呼叫時指定了 `model`，或採用角色預設值 | 查看下方的報告 |

在 dhpk 的 checkout 中，這份報告會列出 Claude Code 過去派發的模型、effort 與規模：

```bash
node scripts/dispatch-telemetry-report.js --since 2026-12-28
```

## 相關參考

- [設定參考](./configuration.zh-TW.md)：所有 key、預設值與設定層級。
- [Hook 擴充](./hook-extension.zh-TW.md)：參與派發的 hook。
- [執行政策](../rules/execution-policy.md)：主 session 遵守的規則。
- [CLI worker 契約](../agent-traps/_common/cli-worker-contract.md)：CLI 角色的確切步驟。
- [ADR-0043](./adr/0043-flow-drive-dispatches-by-task-kind.md) 與 [ADR-0020](./adr/0020-provider-is-a-model-vendor-not-a-host-runtime.md)：為什麼依工作種類派發，以及「provider」的意思。
