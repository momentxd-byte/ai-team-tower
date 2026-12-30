/**
 * P2: Legally verifiable AI & Infrastructure Quota Registry.
 * Rule:
 * - Only display numeric quota when backed by an official, authorized API or response header.
 * - Never fabricate quota percentages, scrape private UIs, or bypass platform restrictions.
 * - Report `unknown` honestly whenever no official programmatic endpoint exists.
 */

export const QUOTA_POLICY_MATRIX = Object.freeze([
  {
    id: 'github-api',
    name: 'GitHub REST API（基礎設施）',
    floor: null,
    officialApiAvailable: true,
    method: 'GET /rate_limit 或回應標頭 X-RateLimit-Remaining',
    legalNote: '官方公開支援；未登入瀏覽器 60 次/小時，已授權代理 5,000 次/小時。'
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    floor: 5,
    officialApiAvailable: false,
    method: '僅支援互動式 App 面板或 CLI `/usage`、`/credits`',
    legalNote: '無公開 REST API 供外部 PWA 自動查詢剩餘額度，真實模式一律顯示「未知」。'
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT（Plus / Pro 訂閱）',
    floor: 3,
    officialApiAvailable: false,
    method: '僅於網頁 Settings → Usage 顯示',
    legalNote: '消費訂閱額度無公開查詢 API；OpenAI Platform API 計費獨立且本專案零新增付費。'
  },
  {
    id: 'dot',
    name: 'Dot',
    floor: 6,
    officialApiAvailable: false,
    method: '僅 Issue #8 單次唯讀監控報告（無配額查詢 API）',
    legalNote: '無公開配額端點，不偽造額度；且未開放 Dot 派工或 24 小時持續監控。'
  },
  {
    id: 'muse',
    name: 'Muse（Karina）',
    floor: 4,
    officialApiAvailable: false,
    method: '尚未串接合法配額來源',
    legalNote: '目前未配置可授權存取之代理端點，不偽造額度。'
  },
  {
    id: 'gemini-helium',
    name: 'Gemini Helium',
    floor: 2,
    officialApiAvailable: false,
    method: '共用 Google Antigravity 5 小時／每週配額',
    legalNote: '無獨立公開額度查詢 API，真實模式顯示「未知」。'
  },
  {
    id: 'grok-build',
    name: 'Grok Build（xAI）',
    floor: 1,
    officialApiAvailable: false,
    method: '僅於 xAI Console Dashboard 顯示週用量',
    legalNote: '無公開第三方查詢 API，且 xAI 開發者 API 屬付費制，未授權金鑰。'
  }
]);

export const AUXILIARY_QUOTA_POLICY_MATRIX = Object.freeze([
  {
    id: 'codex',
    name: 'Codex（高階備援席位）',
    floor: null,
    officialApiAvailable: false,
    method: '待命／未啟用（未確認可用額度或接單權限）',
    legalNote: '保留為高階備援席位，嚴禁派工觸發消耗，真實模式一律顯示「未知」。'
  },
  {
    id: 'cursor',
    name: 'Cursor（尚未接入）',
    floor: null,
    officialApiAvailable: false,
    method: '尚未建立連線證據',
    legalNote: '無連線與額度來源證據，真實模式顯示「未接入／未知」。'
  }
]);

export function resolveRealAgentQuota(agentId, updatedAt) {
  if (agentId === 'boss') {
    return {
      status: 'not_applicable',
      isAvailable: false,
      usedPercent: null,
      remainingLabel: '不適用',
      display: '決策席位（無模型額度限制）',
      source: '系統角色定義',
      updatedAt
    };
  }

  const entry =
    QUOTA_POLICY_MATRIX.find((q) => q.id === agentId) ||
    AUXILIARY_QUOTA_POLICY_MATRIX.find((q) => q.id === agentId);
  return {
    status: 'unknown',
    isAvailable: false,
    usedPercent: null,
    remainingLabel: '未知',
    display: entry ? `未知（${entry.method}）` : '未知（無官方查詢介面）',
    legalNote: entry ? entry.legalNote : '未找到合法官方額度查詢端點',
    source: '官方文件與權限盤點',
    updatedAt
  };
}

export function formatGitHubRateQuota(rateInfo) {
  if (!rateInfo || typeof rateInfo.remaining !== 'number' || typeof rateInfo.limit !== 'number') {
    return {
      status: 'unknown',
      remainingLabel: '未知',
      limit: null,
      remaining: null,
      resetAt: null,
      display: '尚未取得 GitHub API Rate Limit',
      source: 'GitHub REST API',
      updatedAt: null
    };
  }

  const pct = rateInfo.limit > 0 ? Math.round((rateInfo.remaining / rateInfo.limit) * 100) : 0;
  const resetAt = typeof rateInfo.resetAt === 'number' && Number.isFinite(rateInfo.resetAt) ? rateInfo.resetAt : null;
  const resetStr = resetAt
    ? new Date(resetAt).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })
    : '—';
  return {
    status: 'known',
    remainingLabel: `${rateInfo.remaining}/${rateInfo.limit}`,
    usedPercent: 100 - pct,
    limit: rateInfo.limit,
    remaining: rateInfo.remaining,
    resetAt,
    display: `剩餘 ${rateInfo.remaining} / ${rateInfo.limit}（${pct}%，重置 ${resetStr}）`,
    source: rateInfo.source || 'GitHub REST API 回應標頭',
    updatedAt: rateInfo.updatedAt || null
  };
}
