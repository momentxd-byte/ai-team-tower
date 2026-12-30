# AI Team Tower（V0.2）

**AI Team Tower** 是一款專為手機優先打造的 **2.5D 科技辦公大樓剖面式 AI 團隊戰情 PWA**，支援 Android（Chrome / Edge）與 iOS（Safari）加入手機主畫面、離線快取與版本更新。

## V0.2 升級重點

- **P0 版本保留**：V0.1 完整保存於 Git Tag `v0.1.0` 與分支 `release/v0.1`（SHA：`5997dfbcaf99fc53402b228dda01d10ae2b91b49`），隨時可無損回復。
- **P1 真實資料串接與嚴格隔離**：
  - 預設為 **真實資料模式**，即時讀取本公開倉庫 `momentxd-byte/ai-team-tower` 之 GitHub Commits、Issues、Tags 與 Rate-Limit 回應標頭，並以脫敏基準快照 `data/real-snapshot.json` 作為離線降級來源。
  - **模擬展示模式** 獨立於「模擬」切換鈕中，與真實資料完全隔離、絕不混用。
  - 內建 `src/data/sanitizer.js` 安全掃描守衛，確保公開 PWA 不含 API Key、Token 或任何私人信箱內容。
- **P2 合法額度管理**：
  - 僅針對具官方公開來源的 **GitHub REST API** 顯示即時剩餘額度；其餘無官方公開查詢 API 的 AI 平台（Antigravity、ChatGPT 消費訂閱、Dot、Muse、Gemini Helium、Grok Build）一律誠實顯示「未知」並註明原因，絕不偽造。
- **P3 跨 AI 審查自動回報**：
  - 沿用 `ai-relay/v1` 模式 B 協議於本倉庫建立非機密審查請求 Issue，並於監控頁與 3F 審查室即時追蹤 ACK 狀態；未獲 ChatGPT 授權與排程 ACK 前明確標示「等待 ACK（不假設已自動接收）」。

## 本機指令

```bash
npm run sync:telemetry   # 同步本公開倉庫真實快照（含脫敏安全檢查）
npm test                 # 執行 V0.1 + V0.2 全部單元測試
npm run serve            # 啟動本機預覽 (http://127.0.0.1:4173)
```
