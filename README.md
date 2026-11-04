# DiscordBigFatFish

在 Discord 伺服器文字頻道聊天的鯨魚娘。直接提及或回覆 Bot 可以呼叫它。管理員執行 `/install` 後，Bot 也會看同頻道的近期對話，自行決定何時回覆。

- 管理員可用 `/uninstall` 將頻道切回提及或回覆 Bot 才觸發的模式。先前的聊天紀錄仍可用於前文。
- 具備「管理伺服器」權限的成員可用 `/usage` 私下查詢大肥魚在所有伺服器的累積美元費用。使用 Wafer Serverless 時，會按帳戶現行費率估算。
- 一般頻道使用鯨魚娘人設，年齡限制頻道對輸入和候選回覆各做一次審查。
- PostgreSQL 保存對話、實際前文和處理記錄。`turn_log` 每則訊息一列，彙整決策、用量、回覆、來源和工具。可選用 pgvector 語意檢索補充較早的同頻道訊息。
- `command_log` 每個 slash command 一列，記錄執行者、位置、時間、結果及回覆送達狀態。
- 網路搜尋使用自架 SearXNG。圖片在本機以 Tesseract 讀取繁中、簡中和英文文字。

## 開始使用

先在 PostgreSQL 啟用 `vector`，再把 `.env.example` 複製成 `.env`，填入資料庫、Discord 和 LLM 設定。開發時可在測試伺服器註冊 `/install`、`/uninstall` 和 `/usage`。

```sh
bun install --frozen-lockfile --ignore-scripts
bun run db:migrate
bun run commands:deploy --scope guild
bun run dev
```

用 `bun run check` 執行型別檢查與測試。要連真實 PostgreSQL 測試，將 `TEST_DATABASE_URL` 指向已啟用 `vector` 的專用測試資料庫，並以可建立 schema 的帳號執行 `bun test`。測試會自行建立及刪除一個臨時 schema。

正式安裝、服務維護和資料清理請見 [Ubuntu 24.04 LTS 部署](docs/ubuntu.md)。
