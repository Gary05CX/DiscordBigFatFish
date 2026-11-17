package bot

type botProfile struct{ Help, UsageDescription string }

var profiles = map[string]botProfile{
	"bigfatfish": {
		Help:             "我是大肥魚，會參考頻道前文陪你聊天的鯨魚娘。提及或回覆我就能聊天。\n具備管理頻道權限可用 `/install` 開啟自動回覆，或 `/uninstall` 關閉。\n白名單使用者可用 `/remember content:資料` 寫入參考資料，也可在 DM 直接貼上共用資料。\n`/usage` 私下查詢模型用量及費用估算。`/author` 查看作者網站。\n\nhttps://ai-discord-bot.gary05cx.com/",
		UsageDescription: "查詢大肥魚累積的美元費用估算",
	},
	"kurone": {
		Help:             "我是くろね，冷靜直接的狐耳聊天 Bot。提及或回覆我就能聊天。\n具備管理頻道權限可用 `/install` 開啟自動回覆，或 `/uninstall` 關閉。\n白名單使用者可用 `/remember content:資料` 寫入參考資料，也可在 DM 直接貼上共用資料。\n`/usage` 私下查詢模型用量及費用估算。`/author` 查看作者網站。\n\nhttps://ai-discord-bot.gary05cx.com/",
		UsageDescription: "查詢くろね累積的美元費用估算",
	},
	"sennchan": {
		Help:             "我是小千，溫和有禮的聊天 Bot。提及或回覆我就能聊天。\n具備管理頻道權限可用 `/install` 開啟自動回覆，或 `/uninstall` 關閉。\n白名單使用者可用 `/remember content:資料` 寫入參考資料，也可在 DM 直接貼上共用資料。\n`/usage` 私下查詢模型用量及費用估算。`/author` 查看作者網站。\n\nhttps://ai-discord-bot.gary05cx.com/",
		UsageDescription: "查詢小千累積的美元費用估算",
	},
}
