bot會在Discord的text頻道自由跟用戶聊天，聊天的前文可以包括以前，以及最近用戶與他人的對話。
bot的回答不會附有任何思考，來源；但必須留在數據庫。

如果是一個跑過`/install`的頻道，則記下該頻道的ID。
被標記後的頻道跟bot的對話可以無需mention就開啟對話，否則會被mention或reply呼叫。
未安裝或已執行`/uninstall`的頻道，平常不記錄訊息；只有真人mention或reply呼叫bot時，才記錄該次對話並向Discord讀取近期前文。讀取的前文及AI處理紀錄仍須保存，既有資料不清除。

對於非NSFW的頻道，system prompt使用`systemPrompt.md`；對於NSFW的頻道則使用`filterSystemPrompt.md`作為審查，審查通過後則使用`system18Prompt.md`。

在上述記錄範圍內，數據庫必須把所有輸入的對話，包括前文，以及AI輸出的結果，均存在數據庫；AI一切的動作，無論有沒有被觸發回覆，都需要完整log下來。

另外，增加如果沒有在繁體中文的輸入裡，沒有明顯的粵語痕跡，則預設為台灣用戶，使用書面語/國語的系統提示。

Bot對於每一條用戶的發問可以選擇是否要回答，如果被mention，則必須回覆。

Discord 機器人使用 Go／Disgo。共用核心在 DiscordBigFatFish，保留 PostgreSQL 與 DuckDB。TypeScript／Bun 版供相容驗證與回滾。
必須附上`systemd.service`，以及安裝在ubuntu上的說明。

請你預留好分別給llm以及embedding的`BASE_URL`, `API_KEY`, `MODEL`, `EFFORT`.

另外，對於網上搜查的部分，請你參考一下Hermes Agent的搜尋網路功能，用自架等避免使用會產生費用的方式。
對於讀取圖片能力，請你也是做一個本地開銷不大的就可以了。

部署限制：不可 SSH 到使用者提供的 100.83.136.52，也不可代為修改該主機。正式主機的備份、資料庫寫入、Discord 指令註冊、服務變更與回滾由使用者執行。只可使用已授權的唯讀 psql 進行資料庫檢查；公開文件使用範例位址。
