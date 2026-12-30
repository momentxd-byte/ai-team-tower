# AI Team Tower（V0.3）

**AI Team Tower** 是一款專為手機優先打造的 **2.5D 科技辦公大樓剖面式 AI 團隊戰情 PWA**，支援 Android（Chrome / Edge）與 iOS（Safari）加入手機主畫面、背景離線快取、前景自動同步與一鍵更新。

## V0.3 升級重點

- **P0 版本保留與跨 AI 協作**：
  - 完整保留 **V0.2**（Git Tag `v0.2.0` / 分支 `release/v0.2`，SHA：`abcaf3ed101d4bd2aa76f321385242f19136f8c3`）與 **V0.1**（Git Tag `v0.1.0` / 分支 `release/v0.1`，SHA：`5997dfbcaf99fc53402b228dda01d10ae2b91b49`），隨時無損回復。
  - 建立統一 `src/data/relayLifecycle.js` 狀態機，完整追蹤 `ai-relay/v1` 派工、接收、ACK、審查、回報與結案，並支援逐步串接 Dot（6F）、Antigravity（5F）、Muse（4F）、ChatGPT（3F）、Gemini Helium（2F）與 Grok Build（1F）；尚無真實資料者維持「未知」，絕不偽造。
- **P1 手機前景自動同步與一鍵更新**：
  - 保留手動重整鍵與簡潔行動版排版。
  - 開啟 APP 自動同步，前景預設 **每 60 秒自動輪詢**，並搭配 HTTP `ETag / If-None-Match`（`304 Not Modified` 不消耗限額）與剩餘額度自動節流（180 秒 → 300 秒 → 低額度保護暫停）。
  - 透過 `visibilitychange` 偵測：切至背景立即停止輪詢，回到前景自動檢查更新與恢復同步。
  - 偵測到新版 Service Worker 時顯示頁頂與面板一鍵更新按鈕，免重新安裝即可升級。
- **P2 資料正確性與白名單安全**：
  - 實作正向欄位白名單 `src/data/whitelist.js`（搭配 `src/data/sanitizer.js` 雙重防線），確保公開 PWA 僅保留非機密公開欄位。
  - 明確區分 **GitHub 最後活動時間（`githubLastActivityAt`）** 與 **AI 真實工作心跳（`aiHeartbeatAt`）**，修正 ChatGPT 最後活動時間一致性（不再被派工時間覆寫）。
  - 以 `deduplicateTasks` 去重，杜絕同一審查任務重複計數；績效通過率明確標註 **樣本數（`n=`）與統計範圍**；未知進度嚴禁顯示推測百分比；無合法公開 API 之額度維持「未知」。
- **P3 老闆辦公室總覽與 3D 預留架構**：
  - 強化 **7F 老闆專屬辦公室** 面板，一覽全團隊 6F–1F 任務、最新成果、阻塞原因與最後回報，並支援點擊直達該樓層。
  - 透過 `src/renderers/sceneAdapter.js` 保留輕量 2.5D 渲染引擎，同時預留未來升級真正 3D 互動大樓之擴充介面。
- **P4 自動送審與接收模式透明化**：
  - 區分 `auto_scheduled`（自動排程接收）、`manual_github`（人工觸發 GitHub 回覆）、`manual_external`（站外人工轉達）與 `unreceived`（尚未接收），僅於收到 ChatGPT 真實回覆留言後才更新驗收狀態。

## 本機指令

```bash
npm run sync:telemetry   # 同步本公開倉庫真實快照（含白名單過濾與安全掃描）
npm test                 # 執行 V0.1 + V0.2 + V0.3 全部單元測試
npm run serve            # 啟動本機預覽 (http://127.0.0.1:4173)
```
