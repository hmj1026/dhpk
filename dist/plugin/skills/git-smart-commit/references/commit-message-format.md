# Commit message fallback 格式

當消費專案未定義 Project Convention 時，使用下列格式。

```
<type>(<scope>): <簡短描述，繁體中文>
```

## type 對照表

| type | 使用時機 |
|------|---------|
| `feat` | 新增功能、API 或頁面 |
| `fix` | 修復 bug 或異常處理 |
| `style` | 純程式碼格式或樣式調整（不影響邏輯） |
| `refactor` | 程式碼重構（不改變行為） |
| `chore` | 雜務（設定檔、相依套件更新等） |
| `docs` | 文件或註解更新 (如 `openspec/*`) |
| `test` | 新增或修改測試 |

## scope 規則（建議）

- `domain`：領域層業務邏輯
- `infra`：基礎設施或資料儲存實作
- `model`：ActiveRecord 模型
- `controller`：控制器與路由
- `view`：視圖檔與介面
- `frontend`：前端 JS/CSS (Legacy POS)
- `migration`：資料庫異動
- `config`：系統設定與全域配置
- `spec`：OpenSpec 規格與設計文件
- 元件或功能名稱：如果變更落在特定元件或模組（例如 `<core-lib>`、`<billing>` 等專案內部命名）也可以直接寫模組名稱。

## subject 規則

- 使用繁體中文
- 不超過 100 字
- 不以句號結尾
- 用「動詞開頭」：新增、調整、修正、移除、重構
- 簡短描述各別檔案的變更
