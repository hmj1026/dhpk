# Phase Templates

Use these prompts in the response by default. Create an investigation artifact
only when the user asks for one, following the main skill's write boundaries.

## Investigation report

```markdown
# [問題摘要]

## 預期與觀察
- 預期行為與可檢查的症狀：
- Reproduction Check 狀態：紅燈已確認 / BLOCKED / 間歇（附失敗率）
- 執行的命令（已去敏）：
- 紅燈輸出與症狀判定：
- 最小化後仍不可或缺的元素：
- 若為間歇問題，觀察到的失敗次數、嘗試次數與已知條件：

## 證據與追蹤
- 已確認的入口與呼叫或資料路徑：
- 排序後的假設與各自的預測：
- 每個插樁探針（一次一個變數）及結果：
- 效能問題才填：可比較的工作負載、環境與基準數據：
- 尚未取得的證據或安全／權限限制：

## 根因狀態
- 已確認 / 尚未確認：
- 根據與證據位置：

## 修正交接
- Seam 判定（或「沒有正確的 seam」）：
- 清理證明（`[DEBUG-xxxx]` 搜尋結果為 0）：
- 交給 tdd-workflow / flow-drive 的 Reproduction Check：
```

## Illustrative database query

The main skill owns the database access boundary. These are schematic,
read-only examples: use an authorized connection, bind values, select only
needed columns, and apply the row or time bounds required by the approved
environment. Do not use these examples to access a shared database without
authorization.

```sql
-- Adapt parameter and row-limit syntax to the approved database client.
SELECT [needed_columns]
FROM [table_name]
WHERE [key_column] = :key_value
LIMIT :approved_row_limit;
```

## Database evidence record

| Source and scope | Fields checked | Expected | Observed (redacted or summarized) | Time or version | Limitation |
| --- | --- | --- | --- | --- | --- |
| [authorized source] | [needed fields only] | [expected state] | [summary] | [when/version] | [gap] |

## Root-cause finding

```markdown
## 根因狀態
- 結論：已確認 / 未確認
- 最早有證據支持的分歧點：
- 觸發條件：
- 使 Reproduction Check 轉綠的確認探針及結果：
- 仍缺少的證據：
```

## Repair handoff

| Option | Evidence fit | Tradeoff or risk | Verification intent |
| --- | --- | --- | --- |
| [supported option] | [evidence] | [impact or uncertainty] | [observable result] |

Name `tdd-workflow` or `flow-drive` as the next step and pass the
Reproduction Check as its RED start. This template stops at diagnosis and does
not edit production code or apply a repair.
