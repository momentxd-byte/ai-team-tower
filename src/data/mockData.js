/**
 * Explicitly labeled Mock Dataset (v1) for AI Team Tower.
 * All records carry `isMock: true` so the UI never misrepresents mock data as live telemetry.
 * Designed around a fixed reference anchor offset from current time so timestamps stay realistic.
 */

function isoMinutesAgo(baseMs, minutesAgo) {
  return new Date(baseMs - minutesAgo * 60000).toISOString();
}

export function createMockSnapshot(nowMs = Date.now()) {
  const floors = [
    {
      floor: 7,
      id: 'boss',
      name: '老闆（使用者）',
      roomTitle: '老闆專屬辦公室',
      role: '總決策與最終驗收',
      status: 'working',
      avatarTheme: 'boss',
      roomTheme: 'penthouse',
      currentTask: {
        id: 'TEAM-01-REV',
        title: '審閱 AI Team Tower v1 交付與驗收標準',
        progress: 85,
        startedAt: isoMinutesAgo(nowMs, 42),
        lastProgressAt: isoMinutesAgo(nowMs, 3)
      },
      workMinutesToday: 95,
      lastHeartbeat: isoMinutesAgo(nowMs, 1),
      latestOutcome: '核准 TEST-006 跨廠牌驗收結案，正式啟動 TEST-007',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: {
        isAvailable: false,
        display: '決策席位（無模型額度限制）',
        usedPercent: null,
        remainingLabel: '不適用'
      },
      completedTodayCount: 3,
      passRatePercent: 100
    },
    {
      floor: 6,
      id: 'dot',
      name: 'Dot',
      roomTitle: 'Dot 總控室',
      role: '中央調度與跨專案監控',
      status: 'working',
      avatarTheme: 'dot',
      roomTheme: 'command',
      currentTask: {
        id: 'OPS-204',
        title: '協調多專案工單排序與健康巡檢',
        progress: 68,
        startedAt: isoMinutesAgo(nowMs, 55),
        lastProgressAt: isoMinutesAgo(nowMs, 4)
      },
      workMinutesToday: 148,
      lastHeartbeat: isoMinutesAgo(nowMs, 1),
      latestOutcome: '完成 7 層隔離監控節點同步，零重複派工',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: {
        isAvailable: true,
        display: '模擬展示：剩餘 74%（每日配額）',
        usedPercent: 26,
        remainingLabel: '74%（模擬）'
      },
      completedTodayCount: 4,
      passRatePercent: 100
    },
    {
      floor: 5,
      id: 'antigravity',
      name: 'Antigravity',
      roomTitle: 'Antigravity 自主開發室',
      role: '雲端全端自主開發與測試',
      status: 'working',
      avatarTheme: 'antigravity',
      roomTheme: 'engineering',
      currentTask: {
        id: 'TEST-007',
        title: 'AI Team Tower 2.5D PWA 自主建置與手機驗證',
        progress: 78,
        startedAt: isoMinutesAgo(nowMs, 36),
        lastProgressAt: isoMinutesAgo(nowMs, 2)
      },
      workMinutesToday: 174,
      lastHeartbeat: isoMinutesAgo(nowMs, 1),
      latestOutcome: '完成 2.5D 大樓剖面、離線快取與單元測試',
      blockerReason: null,
      acceptanceResult: '待驗收',
      quota: {
        isAvailable: true,
        display: '模擬展示：剩餘 82%（既有訂閱）',
        usedPercent: 18,
        remainingLabel: '82%（模擬）'
      },
      completedTodayCount: 5,
      passRatePercent: 100
    },
    {
      floor: 4,
      id: 'muse',
      name: 'Muse（Karina）',
      roomTitle: 'Muse（Karina）產品開發室',
      role: '產品介面設計與體驗打磨',
      status: 'idle',
      avatarTheme: 'muse',
      roomTheme: 'studio',
      currentTask: null,
      workMinutesToday: 112,
      lastHeartbeat: isoMinutesAgo(nowMs, 5),
      latestOutcome: '交付深淺色設計 Token 與手機版資訊密度規範',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: {
        isAvailable: true,
        display: '模擬展示：剩餘 81%（既有額度）',
        usedPercent: 19,
        remainingLabel: '81%（模擬）'
      },
      completedTodayCount: 3,
      passRatePercent: 100
    },
    {
      floor: 3,
      id: 'chatgpt',
      name: 'ChatGPT',
      roomTitle: 'ChatGPT 審查室',
      role: '獨立技術審查與品質稽核',
      status: 'blocked',
      avatarTheme: 'chatgpt',
      roomTheme: 'review',
      currentTask: {
        id: 'TEST-007-AUDIT',
        title: 'TEST-007 PWA 安裝規格與 Commit SHA 交叉審查',
        progress: 30,
        startedAt: isoMinutesAgo(nowMs, 25),
        lastProgressAt: isoMinutesAgo(nowMs, 12)
      },
      workMinutesToday: 68,
      lastHeartbeat: isoMinutesAgo(nowMs, 6),
      latestOutcome: '完成 TEST-006 跨廠牌時間序獨立複驗（PASS）',
      blockerReason: '等待 5F Antigravity 提交最終 GitHub Commit SHA 與手機實測截圖',
      acceptanceResult: '待驗收',
      quota: {
        isAvailable: true,
        display: '模擬展示：剩餘 69%（既有訂閱）',
        usedPercent: 31,
        remainingLabel: '69%（模擬）'
      },
      completedTodayCount: 2,
      passRatePercent: 100
    },
    {
      floor: 2,
      id: 'gemini-helium',
      name: 'Gemini Helium',
      roomTitle: 'Gemini Helium 技術顧問室',
      role: '系統架構顧問與效能診斷',
      status: 'error',
      avatarTheme: 'helium',
      roomTheme: 'advisory',
      currentTask: {
        id: 'ADV-109',
        title: 'SVG 行動端 60fps 繪製效能基準健檢',
        progress: 40,
        startedAt: isoMinutesAgo(nowMs, 52),
        lastProgressAt: isoMinutesAgo(nowMs, 38)
      },
      workMinutesToday: 86,
      lastHeartbeat: isoMinutesAgo(nowMs, 19),
      latestOutcome: '提供 Service Worker 相對路徑快取架構建議',
      blockerReason: '模擬異常：基準測試腳本逾時且逾 38 分鐘無新進度（觸發異常與疑似停滯）',
      acceptanceResult: 'FAIL',
      quota: {
        isAvailable: true,
        display: '模擬展示：剩餘 91%（高速層）',
        usedPercent: 9,
        remainingLabel: '91%（模擬）'
      },
      completedTodayCount: 2,
      passRatePercent: 67
    },
    {
      floor: 1,
      id: 'grok-build',
      name: 'Grok Build',
      roomTitle: 'Grok Build 備援室',
      role: '快速備援建置與緊急支援',
      status: 'no_data',
      avatarTheme: 'grok',
      roomTheme: 'bunker',
      currentTask: null,
      workMinutesToday: null,
      lastHeartbeat: null,
      latestOutcome: '尚未串接即時回報來源（第一版不偽造數值）',
      blockerReason: null,
      acceptanceResult: '無資料',
      quota: {
        isAvailable: false,
        display: '未串接（尚無額度資料）',
        usedPercent: null,
        remainingLabel: '無資料'
      },
      completedTodayCount: null,
      passRatePercent: null
    }
  ];

  const tasks = [
    {
      id: 'TEST-007',
      title: 'AI Team Tower 2.5D PWA 自主建置與手機驗證',
      ownerFloor: 5,
      ownerName: 'Antigravity',
      state: 'in_progress',
      progress: 78,
      updatedAt: isoMinutesAgo(nowMs, 2),
      acceptance: '待驗收'
    },
    {
      id: 'TEAM-01-REV',
      title: '審閱 AI Team Tower v1 交付與驗收標準',
      ownerFloor: 7,
      ownerName: '老闆（使用者）',
      state: 'in_progress',
      progress: 85,
      updatedAt: isoMinutesAgo(nowMs, 3),
      acceptance: 'PASS'
    },
    {
      id: 'OPS-204',
      title: '協調多專案工單排序與健康巡檢',
      ownerFloor: 6,
      ownerName: 'Dot',
      state: 'in_progress',
      progress: 68,
      updatedAt: isoMinutesAgo(nowMs, 4),
      acceptance: 'PASS'
    },
    {
      id: 'TEST-007-AUDIT',
      title: 'TEST-007 PWA 安裝規格與 Commit SHA 交叉審查',
      ownerFloor: 3,
      ownerName: 'ChatGPT',
      state: 'blocked',
      progress: 30,
      blocker: '等待 5F 提交最終 SHA 與截圖',
      updatedAt: isoMinutesAgo(nowMs, 12),
      acceptance: '待驗收'
    },
    {
      id: 'ADV-109',
      title: 'SVG 行動端 60fps 繪製效能基準健檢',
      ownerFloor: 2,
      ownerName: 'Gemini Helium',
      state: 'error',
      progress: 40,
      blocker: '基準腳本逾時且逾 38 分鐘無新進度',
      updatedAt: isoMinutesAgo(nowMs, 38),
      acceptance: 'FAIL'
    },
    {
      id: 'TEST-006',
      title: '純淨跨廠牌無人值守雙向閉環實驗（17×19=323）',
      ownerFloor: 5,
      ownerName: 'Antigravity',
      state: 'completed',
      progress: 100,
      updatedAt: isoMinutesAgo(nowMs, 92),
      acceptance: 'PASS'
    },
    {
      id: 'UI-SPEC-01',
      title: '深淺色系統 Token 與 2.5D 剖面比例規範',
      ownerFloor: 4,
      ownerName: 'Muse（Karina）',
      state: 'completed',
      progress: 100,
      updatedAt: isoMinutesAgo(nowMs, 130),
      acceptance: 'PASS'
    },
    {
      id: 'RELAY-LAB',
      title: '建立隔離信箱 ai-team-relay-lab 與協議 README',
      ownerFloor: 6,
      ownerName: 'Dot',
      state: 'completed',
      progress: 100,
      updatedAt: isoMinutesAgo(nowMs, 185),
      acceptance: 'PASS'
    }
  ];

  return {
    schemaVersion: 'tower-telemetry/v1',
    isMock: true,
    sourceLabel: '模擬資料 v1（明確標示，非即時生產數據）',
    generatedAt: new Date(nowMs).toISOString(),
    floors,
    tasks
  };
}
